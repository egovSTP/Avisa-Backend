/**
 * GET /admin/usage (T4.2): the usage report, in JSON or CSV (Accept: text/csv), per
 * institution, system or SMS sender, over days in UTC (from and to included).
 *
 * Admins see every institution; a manager only their own (the scope goes into the
 * query). Nothing in it is personal data: counts and names of institutions, systems and
 * senders.
 */
import type { Router } from 'express';
import type pg from 'pg';
import { NotAcceptableError } from '../../http/errors.js';
import { problemResponse, type OpenAPIRegistry } from '../../http/openapi.js';
import { z } from '../../http/zod.js';
import { validate } from '../../middleware/validate.js';
import { actorOf, scopeOf } from '../admin/access.js';
import { ADMIN_SECURITY, ADMIN_TAG, adminProblems } from '../admin/openapi.js';
import { USAGE_GROUPS, usageCsv, usageReport } from './report.js';

/** The longest period one report covers: a year, leap or not. */
export const MAX_REPORT_DAYS = 366;

const DAY_MS = 86_400_000;

const day = z.iso.date({ error: 'Tem de ser uma data AAAA-MM-DD.' });

export const usageQuerySchema = z
  .object({
    from: day.openapi({ description: 'Primeiro dia (UTC), incluído.', example: '2026-12-01' }),
    to: day.openapi({ description: 'Último dia (UTC), incluído.', example: '2026-12-31' }),
    groupBy: z
      .enum(USAGE_GROUPS, { error: 'Tem de ser institution, system ou sender.' })
      .default('institution')
      .openapi({ description: 'Uma linha por instituição, por sistema ou por remetente SMS.' }),
  })
  .refine((q) => q.from <= q.to, { path: ['to'], error: 'Tem de ser igual ou posterior a from.' })
  .refine((q) => (Date.parse(q.to) - Date.parse(q.from)) / DAY_MS < MAX_REPORT_DAYS, {
    path: ['to'],
    error: `O período tem no máximo ${String(MAX_REPORT_DAYS)} dias.`,
  });

const counts = {
  smsMessages: z.int().openapi({ description: 'SMS aceites pela Unitel.' }),
  smsParts: z.int().openapi({ description: 'Partes de SMS (o que a Unitel fatura).' }),
  emails: z
    .int()
    .nullable()
    .openapi({ description: 'E-mails aceites pelo servidor SMTP; null por remetente SMS.' }),
};

const usageReportSchema = z
  .object({
    from: z.string(),
    to: z.string(),
    groupBy: z.enum(USAGE_GROUPS),
    rows: z.array(
      z.object({
        id: z.string().openapi({ description: 'Da instituição, do sistema ou do remetente.' }),
        name: z.string(),
        institution: z
          .object({ id: z.string(), name: z.string() })
          .nullable()
          .openapi({ description: 'Por sistema: a instituição a que pertencia nesses dias.' }),
        ...counts,
      }),
    ),
    totals: z.object(counts),
  })
  .openapi('UsageReport');

const JSON_TYPE = 'application/json';
const CSV_TYPE = 'text/csv';

export function registerUsageRoutes(
  router: Router,
  openapi: OpenAPIRegistry,
  deps: { pool: pg.Pool },
): void {
  openapi.registerPath({
    method: 'get',
    path: '/admin/usage',
    tags: [ADMIN_TAG],
    security: ADMIN_SECURITY,
    summary: 'Relatório de consumo',
    description:
      'SMS, partes de SMS e e-mails aceites pelos fornecedores entre from e to (dias UTC, ' +
      'incluídos), por instituição, por sistema ou por remetente SMS. Em CSV com ' +
      'Accept: text/csv. Um gestor vê só a sua instituição.',
    request: { query: usageQuerySchema },
    responses: {
      200: {
        description: 'O relatório.',
        content: {
          [JSON_TYPE]: { schema: usageReportSchema },
          [CSV_TYPE]: {
            schema: {
              type: 'string',
              description:
                'Cabeçalho id,name,institution_id,institution_name,sms_messages,sms_parts,' +
                'emails e uma linha por grupo, sem totais.',
            },
          },
        },
      },
      ...adminProblems(),
      406: problemResponse('O Accept não aceita JSON nem CSV.'),
    },
  });
  router.get('/usage', validate({ query: usageQuerySchema }), async (req, res) => {
    const format = req.accepts([JSON_TYPE, CSV_TYPE]);
    if (format === false) {
      throw new NotAcceptableError('O relatório de consumo existe em JSON e em CSV (text/csv).');
    }
    const report = await usageReport(deps.pool, scopeOf(actorOf(res)), req.query);
    if (format === CSV_TYPE) {
      const { groupBy, from, to } = report;
      res
        .type('text/csv; charset=utf-8')
        .attachment(`avisa-consumo-${groupBy}-${from}-${to}.csv`)
        .send(usageCsv(report));
      return;
    }
    res.json(report);
  });
}
