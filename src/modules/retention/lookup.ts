/**
 * "Was something sent to this number (or address)?": the notifications to one recipient,
 * before and after the retention purge (T4.3, docs/data-protection.md). Before, the
 * recipient is stored as given; after, only its masked form and its keyed hash are, so
 * the lookup matches either. Without the key only notifications not yet purged are found.
 *
 * For support answering a data subject request: it returns what was sent, when, by which
 * system and how it went, never the content (which the purge removed anyway).
 */
import type { Queryable } from '../../db/transaction.js';
import { recipientHash, type RecipientHashKey, type RecipientKind } from './recipient-hash.js';

export interface RecipientNotification {
  id: string;
  systemName: string;
  institutionId: string;
  createdAt: Date;
  /** The recipient's masked form after the purge; null while the content is kept. */
  purgedAt: Date | null;
  deliveries: { channel: string; status: string }[];
}

interface Row {
  id: string;
  system_name: string;
  institution_id: string;
  created_at: Date;
  purged_at: Date | null;
  deliveries: { channel: string; status: string }[] | null;
}

const COLUMNS = {
  phone: { raw: 'recipient_phone', hash: 'recipient_phone_hash' },
  email: { raw: 'recipient_email', hash: 'recipient_email_hash' },
} as const;

/**
 * Every notification to the recipient, newest first. `recipient` must be normalised as
 * stored (normalizeRecipient): E.164, or the address in lower case.
 */
export async function findNotificationsTo(
  db: Queryable,
  key: RecipientHashKey | null,
  kind: RecipientKind,
  recipient: string,
): Promise<RecipientNotification[]> {
  const column = COLUMNS[kind];
  const hash = key === null ? null : recipientHash(key, recipient);
  const { rows } = await db.query<Row>(
    `SELECT n.id, s.name AS system_name, s.institution_id, n.created_at, c.purged_at,
            (SELECT json_agg(json_build_object('channel', d.channel, 'status', d.status)
                             ORDER BY d.channel)
               FROM deliveries d WHERE d.notification_id = n.id) AS deliveries
       FROM notifications n
       JOIN systems s ON s.id = n.system_id
       LEFT JOIN notification_contents c ON c.notification_id = n.id
      WHERE n.${column.raw} = $1 OR ($2::text IS NOT NULL AND n.${column.hash} = $2)
      ORDER BY n.created_at DESC`,
    [recipient, hash],
  );
  return rows.map((row) => ({
    id: row.id,
    systemName: row.system_name,
    institutionId: row.institution_id,
    createdAt: row.created_at,
    purgedAt: row.purged_at,
    deliveries: row.deliveries ?? [],
  }));
}
