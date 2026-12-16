/**
 * GET /admin/people?email= (T9.1, ADR 0011): the Autentica person with exactly this
 * e-mail, for a dashboard send to them in the inbox. Their id and a masked name, or 404.
 * Limited per person per hour (service.ts). The address is in the query, so neither this
 * process's request log nor the load balancer's access log keeps the query of this route
 * (PATHS_WITHOUT_QUERY_IN_LOGS in middleware/request-logger.ts; deploy/nginx/avisa-lb.conf).
 */
import type { Router } from 'express';
import { problemResponse, type OpenAPIRegistry } from '../../http/openapi.js';
import { z } from '../../http/zod.js';
import { validate } from '../../middleware/validate.js';
import { actorOf } from '../admin/access.js';
import { ADMIN_SECURITY, ADMIN_TAG, adminProblems } from '../admin/openapi.js';
import type { PeopleService } from './service.js';

const peopleQuerySchema = z.strictObject({
  email: z
    .email({ error: 'Indique um endereço de e-mail completo.' })
    .max(254)
    .openapi({ description: 'O endereço completo: nunca uma parte dele.' }),
});

const foundPersonSchema = z
  .object({
    userId: z.string().openapi({ description: 'O id no Autentica: recipient.userId.' }),
    maskedName: z
      .string()
      .nullable()
      .openapi({ description: 'Para confirmar: «A** C****». null sem nome no Autentica.' }),
  })
  .openapi('FoundPerson');

export function registerPeopleRoutes(
  router: Router,
  openapi: OpenAPIRegistry,
  people: PeopleService,
): void {
  openapi.registerPath({
    tags: [ADMIN_TAG],
    security: ADMIN_SECURITY,
    method: 'get',
    path: '/admin/people',
    summary: 'Encontrar uma pessoa do Autentica pelo e-mail',
    description:
      'Só por endereço completo, para enviar para a caixa de uma pessoa. Devolve o seu id e o ' +
      'nome mascarado, para confirmar. Cada procura conta para um limite por hora, encontre ' +
      'ou não alguém.',
    request: { query: peopleQuerySchema },
    responses: {
      200: {
        description: 'A pessoa.',
        content: { 'application/json': { schema: foundPersonSchema } },
      },
      ...adminProblems(),
      404: problemResponse('Nenhuma pessoa ativa tem este endereço.'),
      409: problemResponse('Mais de uma pessoa tem este endereço.'),
      429: problemResponse('Limite de procuras por hora atingido; Retry-After diz quando.'),
      503: problemResponse('O Autentica não respondeu, ou a ligação não está configurada.'),
    },
  });
  router.get('/people', validate({ query: peopleQuerySchema }), async (req, res) => {
    res.json(await people.findByEmail(actorOf(res), req.query.email));
  });
}
