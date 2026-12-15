/**
 * Managing senders through the admin API and CLI (T4.1). Admins only; every write is
 * audited in its transaction.
 *
 * - SMS senders: the Sender IDs registered at Unitel. Created, enabled and disabled
 *   here; assigned to systems in the systems service.
 * - E-mail senders: mailboxes on the allowed domains (EMAIL_SENDER_ALLOWED_DOMAINS,
 *   avisa.gov.st by default), with the reference of their SMTP credential, never the
 *   secret itself.
 * - Avisa's default e-mail sender (settings), which must stay active, and each
 *   institution's default.
 */
import type pg from 'pg';
import type { Queryable } from '../../db/transaction.js';
import { ConflictError, NotFoundError, ValidationError } from '../../http/errors.js';
import type { AdminActor } from '../admin/access.js';
import { auditedWrite, changes } from '../admin/audit.js';

const PG_UNIQUE_VIOLATION = '23505';

export interface SmsSenderView {
  id: string;
  name: string;
  active: boolean;
  /** Systems it is assigned to. */
  systemCount: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface EmailSenderView {
  id: string;
  address: string;
  displayName: string | null;
  /** Where the SMTP credential is (vault key or environment prefix). Never the secret. */
  credentialRef: string;
  active: boolean;
  /** True for Avisa's default sender. */
  isDefault: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface EmailSenderInput {
  address: string;
  displayName?: string | null;
  credentialRef: string;
  active?: boolean;
}

export type EmailSenderPatch = Partial<Omit<EmailSenderInput, 'address'>>;

function isUnique(error: unknown): boolean {
  return (error as { code?: string }).code === PG_UNIQUE_VIOLATION;
}

async function smsSenderById(db: Queryable, id: string): Promise<SmsSenderView | null> {
  const { rows } = await db.query<SmsSenderView>(
    `SELECT s.id, s.name, s.active, s.created_at AS "createdAt", s.updated_at AS "updatedAt",
            (SELECT count(*)::int FROM system_sms_senders a WHERE a.sms_sender_id = s.id)
              AS "systemCount"
       FROM sms_senders s WHERE s.id = $1`,
    [id],
  );
  return rows[0] ?? null;
}

const EMAIL_SENDER_COLUMNS = `e.id, e.address, e.display_name AS "displayName",
  e.credential_ref AS "credentialRef", e.active,
  coalesce(e.id = (SELECT default_email_sender_id FROM settings WHERE id), false) AS "isDefault",
  e.created_at AS "createdAt", e.updated_at AS "updatedAt"`;

async function emailSenderById(db: Queryable, id: string): Promise<EmailSenderView | null> {
  const { rows } = await db.query<EmailSenderView>(
    `SELECT ${EMAIL_SENDER_COLUMNS} FROM email_senders e WHERE e.id = $1`,
    [id],
  );
  return rows[0] ?? null;
}

export function senderAdminService(deps: { pool: pg.Pool; allowedDomains: readonly string[] }) {
  const { pool } = deps;

  function checkDomain(address: string): void {
    const domain = address.slice(address.lastIndexOf('@') + 1);
    if (!deps.allowedDomains.includes(domain)) {
      throw new ValidationError([
        {
          location: 'body',
          pointer: '/address',
          detail: `O endereço tem de ser de um destes domínios: ${deps.allowedDomains.join(', ')}.`,
        },
      ]);
    }
  }

  return {
    // --- SMS senders -----------------------------------------------------------------

    async listSmsSenders(): Promise<SmsSenderView[]> {
      const { rows } = await pool.query<SmsSenderView>(
        `SELECT s.id, s.name, s.active, s.created_at AS "createdAt", s.updated_at AS "updatedAt",
                (SELECT count(*)::int FROM system_sms_senders a WHERE a.sms_sender_id = s.id)
                  AS "systemCount"
           FROM sms_senders s ORDER BY s.name`,
      );
      return rows;
    },

    async createSmsSender(
      actor: AdminActor,
      input: { name: string; active?: boolean },
    ): Promise<SmsSenderView> {
      try {
        return await auditedWrite(pool, actor, async (client) => {
          const { rows } = await client.query<{ id: string }>(
            'INSERT INTO sms_senders (name, active) VALUES ($1, $2) RETURNING id',
            [input.name, input.active ?? true],
          );
          const id = rows[0]?.id;
          if (id === undefined) throw new Error('INSERT INTO sms_senders returned no row');
          const created = await smsSenderById(client, id);
          if (created === null) throw new Error('sms sender vanished');
          return {
            result: created,
            audit: {
              action: 'sms-sender.create',
              targetType: 'sms-sender',
              targetId: id,
              institutionId: null,
              diff: changes(null, { name: created.name, active: created.active }),
            },
          };
        });
      } catch (error) {
        if (isUnique(error)) throw new ConflictError('Já existe um remetente SMS com este nome.');
        throw error;
      }
    },

    async setSmsSenderActive(
      actor: AdminActor,
      id: string,
      active: boolean,
    ): Promise<SmsSenderView> {
      return auditedWrite(pool, actor, async (client) => {
        const { rows } = await client.query<{ active: boolean }>(
          'SELECT active FROM sms_senders WHERE id = $1 FOR UPDATE',
          [id],
        );
        const before = rows[0];
        if (before === undefined) throw new NotFoundError('Este remetente SMS não existe.');
        if (before.active !== active) {
          await client.query(
            'UPDATE sms_senders SET active = $2, updated_at = now() WHERE id = $1',
            [id, active],
          );
        }
        const after = await smsSenderById(client, id);
        if (after === null) throw new Error('sms sender vanished');
        return {
          result: after,
          audit:
            before.active === active
              ? null
              : {
                  action: active ? 'sms-sender.enable' : 'sms-sender.disable',
                  targetType: 'sms-sender',
                  targetId: id,
                  institutionId: null,
                  diff: { active: { from: before.active, to: active } },
                },
        };
      });
    },

    // --- e-mail senders --------------------------------------------------------------

    async listEmailSenders(): Promise<EmailSenderView[]> {
      const { rows } = await pool.query<EmailSenderView>(
        `SELECT ${EMAIL_SENDER_COLUMNS} FROM email_senders e ORDER BY e.address`,
      );
      return rows;
    },

    async createEmailSender(actor: AdminActor, input: EmailSenderInput): Promise<EmailSenderView> {
      checkDomain(input.address);
      try {
        return await auditedWrite(pool, actor, async (client) => {
          const values = {
            address: input.address,
            displayName: input.displayName ?? null,
            credentialRef: input.credentialRef,
            active: input.active ?? true,
          };
          const { rows } = await client.query<{ id: string }>(
            `INSERT INTO email_senders (address, display_name, credential_ref, active)
             VALUES ($1, $2, $3, $4) RETURNING id`,
            Object.values(values),
          );
          const id = rows[0]?.id;
          if (id === undefined) throw new Error('INSERT INTO email_senders returned no row');
          const created = await emailSenderById(client, id);
          if (created === null) throw new Error('e-mail sender vanished');
          return {
            result: created,
            audit: {
              action: 'email-sender.create',
              targetType: 'email-sender',
              targetId: id,
              institutionId: null,
              diff: changes(null, values),
            },
          };
        });
      } catch (error) {
        if (isUnique(error)) throw new ConflictError('Já existe um remetente com este endereço.');
        throw error;
      }
    },

    async updateEmailSender(
      actor: AdminActor,
      id: string,
      patch: EmailSenderPatch,
    ): Promise<EmailSenderView> {
      return auditedWrite(pool, actor, async (client) => {
        const before = await emailSenderById(client, id);
        if (before === null) throw new NotFoundError('Este remetente de e-mail não existe.');
        await client.query('SELECT 1 FROM email_senders WHERE id = $1 FOR UPDATE', [id]);
        if (patch.active === false && before.isDefault) {
          throw new ConflictError(
            'Este é o remetente predefinido do Avisa: escolha outro predefinido antes de o desativar.',
          );
        }
        const diff = changes(
          {
            displayName: before.displayName,
            credentialRef: before.credentialRef,
            active: before.active,
          },
          patch,
        );
        if (Object.keys(diff).length > 0) {
          await client.query(
            `UPDATE email_senders
                SET display_name = CASE WHEN $2 THEN $3 ELSE display_name END,
                    credential_ref = coalesce($4, credential_ref),
                    active = coalesce($5, active),
                    updated_at = now()
              WHERE id = $1`,
            [
              id,
              patch.displayName !== undefined,
              patch.displayName ?? null,
              patch.credentialRef ?? null,
              patch.active ?? null,
            ],
          );
        }
        const after = await emailSenderById(client, id);
        if (after === null) throw new Error('e-mail sender vanished');
        return {
          result: after,
          audit:
            Object.keys(diff).length === 0
              ? null
              : {
                  action: 'email-sender.update',
                  targetType: 'email-sender',
                  targetId: id,
                  institutionId: null,
                  diff,
                },
        };
      });
    },

    // --- defaults ----------------------------------------------------------------------

    async defaultEmailSender(): Promise<EmailSenderView | null> {
      const { rows } = await pool.query<EmailSenderView>(
        `SELECT ${EMAIL_SENDER_COLUMNS}
           FROM settings t JOIN email_senders e ON e.id = t.default_email_sender_id WHERE t.id`,
      );
      return rows[0] ?? null;
    },

    /** Avisa's default: an active sender. */
    async setDefaultEmailSender(
      actor: AdminActor,
      emailSenderId: string,
    ): Promise<EmailSenderView> {
      return auditedWrite(pool, actor, async (client) => {
        const sender = await emailSenderById(client, emailSenderId);
        if (sender === null) {
          throw new ValidationError([
            {
              location: 'body',
              pointer: '/emailSenderId',
              detail: 'Este remetente de e-mail não existe.',
            },
          ]);
        }
        if (!sender.active) {
          throw new ValidationError([
            {
              location: 'body',
              pointer: '/emailSenderId',
              detail: 'Este remetente de e-mail está desativado.',
            },
          ]);
        }
        const { rows } = await client.query<{ previous: string | null }>(
          'SELECT default_email_sender_id AS previous FROM settings WHERE id FOR UPDATE',
        );
        const previous = rows[0]?.previous ?? null;
        if (previous !== emailSenderId) {
          await client.query(
            'UPDATE settings SET default_email_sender_id = $1, updated_at = now() WHERE id',
            [emailSenderId],
          );
        }
        return {
          result: { ...sender, isDefault: true },
          audit:
            previous === emailSenderId
              ? null
              : {
                  action: 'settings.default-email-sender',
                  targetType: 'settings',
                  targetId: null,
                  institutionId: null,
                  diff: { defaultEmailSenderId: { from: previous, to: emailSenderId } },
                },
        };
      });
    },

    /** An institution's default sender, or none (null): its systems then use Avisa's. */
    async setInstitutionDefaultEmailSender(
      actor: AdminActor,
      institutionId: string,
      emailSenderId: string | null,
    ): Promise<void> {
      await auditedWrite(pool, actor, async (client) => {
        const { rows } = await client.query<{ previous: string | null }>(
          'SELECT default_email_sender_id AS previous FROM institutions WHERE id = $1 FOR UPDATE',
          [institutionId],
        );
        const institution = rows[0];
        if (institution === undefined) {
          throw new NotFoundError('Não existe nenhuma instituição com este identificador.');
        }
        if (emailSenderId !== null) {
          const sender = await emailSenderById(client, emailSenderId);
          if (!sender?.active) {
            throw new ValidationError([
              {
                location: 'body',
                pointer: '/emailSenderId',
                detail:
                  sender === null
                    ? 'Este remetente de e-mail não existe.'
                    : 'Este remetente de e-mail está desativado.',
              },
            ]);
          }
        }
        if (institution.previous === emailSenderId) return { result: undefined, audit: null };
        await client.query(
          'UPDATE institutions SET default_email_sender_id = $2, updated_at = now() WHERE id = $1',
          [institutionId, emailSenderId],
        );
        return {
          result: undefined,
          audit: {
            action: 'institution.default-email-sender',
            targetType: 'institution',
            targetId: institutionId,
            institutionId,
            diff: { defaultEmailSenderId: { from: institution.previous, to: emailSenderId } },
          },
        };
      });
    },

    async findSmsSenderByName(name: string): Promise<SmsSenderView | null> {
      const { rows } = await pool.query<{ id: string }>(
        'SELECT id FROM sms_senders WHERE name = $1',
        [name],
      );
      return rows[0] === undefined ? null : smsSenderById(pool, rows[0].id);
    },

    async findEmailSenderByAddress(address: string): Promise<EmailSenderView | null> {
      const { rows } = await pool.query<{ id: string }>(
        'SELECT id FROM email_senders WHERE address = $1',
        [address.toLowerCase()],
      );
      return rows[0] === undefined ? null : emailSenderById(pool, rows[0].id);
    },
  };
}

export type SenderAdminService = ReturnType<typeof senderAdminService>;
