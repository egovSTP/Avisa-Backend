/**
 * /admin/email-suppressions (T4.1, the list from T3.3). Admins only.
 *
 * Addresses are personal data: the list shows them masked, and one is found by its whole
 * address (a person asks why their e-mails stopped). Removing an address keeps the row
 * (removed_at, removed_by) and is audited with the address masked. The address travels in
 * the body, never in the URL, so it reaches no access log.
 */
import type { Router } from 'express';
import type pg from 'pg';
import { NotFoundError } from '../../http/errors.js';
import { problemResponse, type OpenAPIRegistry } from '../../http/openapi.js';
import { z } from '../../http/zod.js';
import { maskEmail } from '../../logging/redact.js';
import { validate } from '../../middleware/validate.js';
import { actorOf, adminOnly } from '../admin/access.js';
import { auditedWrite } from '../admin/audit.js';
import { ADMIN_SECURITY, ADMIN_TAG, adminProblems } from '../admin/openapi.js';
import { emailAddress, timestamp } from '../admin/schemas.js';
import { listSuppressions, removeSuppression } from './repository.js';

const suppressionSchema = z
  .object({
    address: z.string().openapi({ description: 'Mascarado, como j***@example.org.' }),
    reason: z.enum(['invalid_address', 'repeated_hard_bounces']),
    status: z.string().openapi({ description: 'O código DSN que a suprimiu, e.g. 5.1.1.' }),
    suppressedAt: timestamp,
  })
  .openapi('EmailSuppression');

const listBodySchema = z
  .strictObject({
    address: emailAddress.optional().openapi({ description: 'Só este endereço (completo).' }),
    limit: z.int().min(1).max(500).default(100),
    offset: z.int().min(0).default(0),
  })
  .openapi('EmailSuppressionSearch');

const removeBodySchema = z
  .strictObject({ address: emailAddress })
  .openapi('RemoveEmailSuppression');

export function registerSuppressionRoutes(
  router: Router,
  openapi: OpenAPIRegistry,
  deps: { pool: pg.Pool },
): void {
  const common = { tags: [ADMIN_TAG], security: ADMIN_SECURITY };

  openapi.registerPath({
    ...common,
    method: 'post',
    path: '/admin/email-suppressions/search',
    summary: 'Listar os endereços suprimidos',
    description:
      'Os endereços a que o Avisa deixou de enviar e-mail (devoluções definitivas), ' +
      'mascarados. Para encontrar um, indique-o completo (no corpo, nunca no URL).',
    request: {
      body: { required: true, content: { 'application/json': { schema: listBodySchema } } },
    },
    responses: {
      200: {
        description: 'Os endereços suprimidos, mais recentes primeiro.',
        content: { 'application/json': { schema: z.array(suppressionSchema) } },
      },
      ...adminProblems({ write: true }),
    },
  });
  router.post(
    '/email-suppressions/search',
    adminOnly(),
    validate({ body: listBodySchema }),
    async (req, res) => {
      const rows = await listSuppressions(deps.pool, req.body);
      res.json(
        rows.map((row) => ({
          address: maskEmail(row.address),
          reason: row.reason,
          status: row.status,
          suppressedAt: row.suppressedAt,
        })),
      );
    },
  );

  openapi.registerPath({
    ...common,
    method: 'post',
    path: '/admin/email-suppressions/remove',
    summary: 'Voltar a enviar para um endereço',
    description:
      'Tira o endereço da lista de supressão; o histórico fica. Uma nova devolução ' +
      'definitiva volta a suprimi-lo.',
    request: {
      body: { required: true, content: { 'application/json': { schema: removeBodySchema } } },
    },
    responses: {
      204: { description: 'Removido da lista.' },
      ...adminProblems({ write: true }),
      404: problemResponse('O endereço não está suprimido.'),
    },
  });
  router.post(
    '/email-suppressions/remove',
    adminOnly(),
    validate({ body: removeBodySchema }),
    async (req, res) => {
      const actor = actorOf(res);
      const { address } = req.body;
      await auditedWrite(deps.pool, actor, async (client) => {
        if (!(await removeSuppression(client, address, actor.sub))) {
          throw new NotFoundError('Este endereço não está na lista de supressão.');
        }
        return {
          result: undefined,
          audit: {
            action: 'email-suppression.remove',
            targetType: 'email-suppression',
            targetId: maskEmail(address),
            institutionId: null,
            diff: { removed: { from: null, to: maskEmail(address) } },
          },
        };
      });
      res.status(204).end();
    },
  );
}
