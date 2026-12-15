/**
 * /admin/templates and /admin/base-templates (T4.1). Admins reach every system's
 * templates; managers only their institution's (404 for the others), and they write them
 * too: create, new versions, publish, copy a base template, test-send.
 */
import type { Router } from 'express';
import { problemResponse, type OpenAPIRegistry } from '../../http/openapi.js';
import { z } from '../../http/zod.js';
import { validate } from '../../middleware/validate.js';
import { actorOf, scopeOf } from '../admin/access.js';
import { ADMIN_SECURITY, ADMIN_TAG, adminProblems } from '../admin/openapi.js';
import { idParamsSchema, timestamp, uuidParam } from '../admin/schemas.js';
import { notificationAcceptedSchema } from '../notifications/schemas.js';
import type { TemplateAdminService } from './admin.js';

const CHANNELS = ['sms', 'email', 'inapp'] as const;

/** A text field of a version: blank is no content. */
const text = (max: number) =>
  z
    .string()
    .max(max, `Até ${String(max)} caracteres.`)
    .nullable()
    .default(null)
    .transform((value) => (value === null || value.trim() === '' ? null : value));

export const definitionSchema = z
  .strictObject({
    variables: z
      .array(z.unknown())
      .max(100)
      .default([])
      .openapi({
        description:
          'Declarações: {name, type, required, description, example}. type: string, number, ' +
          'date, money, link ou list. example é o valor de amostra usado para validar, ' +
          'pré-visualizar e enviar em teste.',
        example: [
          { name: 'nome', type: 'string', example: 'Joana Silva' },
          { name: 'valor', type: 'money', example: '1500.00' },
        ],
      }),
    smsText: text(1_600),
    emailSubject: text(300),
    emailText: text(100_000),
    emailHtml: text(200_000),
    inappTitle: text(200),
    inappBody: text(5_000),
    inappLink: text(2_048),
  })
  .openapi('TemplateDefinition');

const templateSummarySchema = z
  .object({
    id: z.uuid(),
    key: z.string(),
    description: z.string().nullable(),
    active: z.boolean(),
    system: z.object({
      id: z.uuid(),
      name: z.string(),
      displayName: z.string(),
      institutionId: z.string(),
    }),
    basedOn: z
      .object({ id: z.uuid(), key: z.string() })
      .nullable()
      .openapi({ description: 'O modelo pronto a usar de que foi copiado.' }),
    currentVersion: z.int().nullable().openapi({ description: 'A versão publicada em uso.' }),
    lastPublishedAt: timestamp.nullable(),
    channels: z.array(z.enum(CHANNELS)),
    draftVersion: z.int().nullable().openapi({ description: 'A última versão, se for rascunho.' }),
  })
  .openapi('TemplateSummary');

const versionSummarySchema = z.object({
  version: z.int(),
  channels: z.array(z.enum(CHANNELS)),
  createdAt: timestamp,
  publishedAt: timestamp.nullable().openapi({ description: 'null: rascunho.' }),
});

const templateSchema = templateSummarySchema
  .extend({ versions: z.array(versionSummarySchema) })
  .openapi('Template');

const versionSchema = versionSummarySchema
  .extend({ id: z.uuid(), definition: definitionSchema })
  .openapi('TemplateVersion');

const templateKey = z
  .string()
  .regex(
    /^[a-z0-9](?:[a-z0-9-]{0,98}[a-z0-9])?$/,
    'Use letras minúsculas, algarismos e hífenes (até 100 caracteres).',
  )
  .openapi({ example: 'recibo-pagamento' });

const createTemplateSchema = z
  .strictObject({
    systemId: uuidParam,
    key: templateKey,
    description: z.string().trim().max(500).nullable().optional(),
    definition: definitionSchema,
    publish: z.boolean().default(true).openapi({ description: 'false: guarda como rascunho.' }),
  })
  .openapi('CreateTemplate');

const newVersionSchema = z
  .strictObject({
    definition: definitionSchema,
    publish: z.boolean().default(true),
  })
  .openapi('NewTemplateVersion');

const versionParamsSchema = z.object({
  id: uuidParam,
  version: z.coerce.number().int('Tem de ser um número inteiro.').min(1).max(1_000_000),
});

const sourceFields = {
  version: z
    .int()
    .min(1)
    .optional()
    .openapi({ description: 'Uma versão guardada (rascunho ou não).' }),
  definition: definitionSchema.optional().openapi({
    description: 'Um rascunho por guardar. Sem version nem definition: a última versão.',
  }),
};

const previewBodySchema = z
  .strictObject({
    ...sourceFields,
    variables: z.record(z.string(), z.unknown()).optional().openapi({
      description: 'Outros valores; sem eles, os exemplos das variáveis.',
    }),
  })
  .refine((b) => b.version === undefined || b.definition === undefined, {
    error: 'Indique version ou definition, não ambos.',
  })
  .openapi('TemplatePreviewRequest');

const previewSchema = z
  .object({
    channels: z.array(z.enum(CHANNELS)),
    variables: z.record(z.string(), z.unknown()),
    sms: z.object({ text: z.string(), parts: z.int() }).optional(),
    email: z
      .object({ subject: z.string(), html: z.string(), text: z.string() })
      .optional()
      .openapi({ description: 'No layout comum, como chegaria. Mostrar num iframe isolado.' }),
    inapp: z
      .object({ title: z.string().nullable(), body: z.string(), link: z.string().nullable() })
      .optional(),
  })
  .openapi('TemplatePreview');

const testSendBodySchema = z
  .strictObject({
    channel: z.enum(['sms', 'email']),
    ...sourceFields,
  })
  .refine((b) => b.version === undefined || b.definition === undefined, {
    error: 'Indique version ou definition, não ambos.',
  })
  .openapi('TemplateTestSend');

const testSendResultSchema = z
  .object({
    notification: notificationAcceptedSchema,
    sentTo: z.string().openapi({ description: 'O seu endereço, mascarado.' }),
    remainingToday: z.int(),
  })
  .openapi('TemplateTestSendResult');

const templateQuerySchema = z.object({ systemId: uuidParam.optional() });

const baseTemplateSchema = z
  .object({
    id: z.uuid(),
    key: z.string(),
    description: z.string().nullable(),
    version: z.int(),
    variables: z.unknown(),
    channel: z
      .enum(['email', 'sms', 'inapp'])
      .openapi({ description: 'O canal do modelo: cada modelo base tem conteúdo para um só.' }),
    emailSubject: z.string().nullable(),
    smsText: z.string().nullable(),
    inappTitle: z.string().nullable(),
    inappBody: z.string().nullable(),
  })
  .openapi('BaseTemplate');

const copyBaseSchema = z
  .strictObject({
    systemId: uuidParam,
    key: templateKey.optional().openapi({ description: 'Por omissão, a chave do modelo base.' }),
    description: z.string().trim().max(500).optional(),
  })
  .openapi('CopyBaseTemplate');

const baseParamsSchema = z.object({ key: templateKey });

export function registerTemplateRoutes(
  router: Router,
  openapi: OpenAPIRegistry,
  templates: TemplateAdminService,
): void {
  const json = <T extends z.ZodType>(schema: T, description: string) => ({
    description,
    content: { 'application/json': { schema } },
  });
  const body = <T extends z.ZodType>(schema: T) => ({
    required: true,
    content: { 'application/json': { schema } },
  });
  const common = { tags: [ADMIN_TAG], security: ADMIN_SECURITY };
  const notFound = { 404: problemResponse('Não existe, ou é de outra instituição.') };

  openapi.registerPath({
    ...common,
    method: 'get',
    path: '/admin/templates',
    summary: 'Listar modelos',
    description: 'Com a chave, os canais, a versão em uso e a data da última publicação.',
    request: { query: templateQuerySchema },
    responses: { 200: json(z.array(templateSummarySchema), 'Os modelos.'), ...adminProblems() },
  });
  router.get('/templates', validate({ query: templateQuerySchema }), async (req, res) => {
    res.json(await templates.list(scopeOf(actorOf(res)), req.query));
  });

  openapi.registerPath({
    ...common,
    method: 'post',
    path: '/admin/templates',
    summary: 'Criar um modelo',
    description:
      'Com a versão 1, validada e renderizada com os exemplos das variáveis; publicada, ou ' +
      'rascunho com publish: false.',
    request: { body: body(createTemplateSchema) },
    responses: {
      201: json(templateSchema, 'Criado.'),
      ...adminProblems(),
      404: problemResponse('O sistema não existe, ou é de outra instituição.'),
      409: problemResponse('O sistema já tem um modelo com esta chave, ou foi retirado.'),
    },
  });
  router.post('/templates', validate({ body: createTemplateSchema }), async (req, res) => {
    const { systemId, ...input } = req.body;
    const created = await templates.create(actorOf(res), systemId, input);
    res.status(201).location(`templates/${created.id}`).json(created);
  });

  openapi.registerPath({
    ...common,
    method: 'get',
    path: '/admin/templates/{id}',
    summary: 'Consultar um modelo e as suas versões',
    request: { params: idParamsSchema },
    responses: { 200: json(templateSchema, 'O modelo.'), ...adminProblems(), ...notFound },
  });
  router.get('/templates/:id', validate({ params: idParamsSchema }), async (req, res) => {
    res.json(await templates.get(scopeOf(actorOf(res)), req.params.id));
  });

  openapi.registerPath({
    ...common,
    method: 'get',
    path: '/admin/templates/{id}/versions/{version}',
    summary: 'Consultar uma versão',
    description: 'As versões nunca mudam: cada alteração é uma versão nova.',
    request: { params: versionParamsSchema },
    responses: { 200: json(versionSchema, 'A versão.'), ...adminProblems(), ...notFound },
  });
  router.get(
    '/templates/:id/versions/:version',
    validate({ params: versionParamsSchema }),
    async (req, res) => {
      res.json(
        await templates.getVersion(scopeOf(actorOf(res)), req.params.id, req.params.version),
      );
    },
  );

  openapi.registerPath({
    ...common,
    method: 'post',
    path: '/admin/templates/{id}/versions',
    summary: 'Publicar uma versão nova',
    description:
      'Validada (variáveis declaradas e usadas) e renderizada com os exemplos; com ' +
      'publish: false fica como rascunho.',
    request: { params: idParamsSchema, body: body(newVersionSchema) },
    responses: { 201: json(versionSchema, 'Criada.'), ...adminProblems(), ...notFound },
  });
  router.post(
    '/templates/:id/versions',
    validate({ params: idParamsSchema, body: newVersionSchema }),
    async (req, res) => {
      res.status(201).json(await templates.addVersion(actorOf(res), req.params.id, req.body));
    },
  );

  openapi.registerPath({
    ...common,
    method: 'post',
    path: '/admin/templates/{id}/versions/{version}/publish',
    summary: 'Publicar um rascunho',
    description: 'Só a última versão. A partir daí é a usada pelos pedidos.',
    request: { params: versionParamsSchema },
    responses: {
      200: json(versionSchema, 'Publicada.'),
      ...adminProblems(),
      ...notFound,
      409: problemResponse('Já publicada, ou há uma versão mais recente.'),
    },
  });
  router.post(
    '/templates/:id/versions/:version/publish',
    validate({ params: versionParamsSchema }),
    async (req, res) => {
      res.json(await templates.publish(actorOf(res), req.params.id, req.params.version));
    },
  );

  openapi.registerPath({
    ...common,
    method: 'post',
    path: '/admin/templates/{id}/preview',
    summary: 'Pré-visualizar',
    description:
      'Renderiza uma versão, ou um rascunho por guardar, com os exemplos das variáveis: o SMS ' +
      'como é enviado (GSM-7, partes), o e-mail no layout comum, a mensagem na aplicação.',
    request: { params: idParamsSchema, body: body(previewBodySchema) },
    responses: { 200: json(previewSchema, 'A pré-visualização.'), ...adminProblems(), ...notFound },
  });
  router.post(
    '/templates/:id/preview',
    validate({ params: idParamsSchema, body: previewBodySchema }),
    async (req, res) => {
      res.json(await templates.preview(scopeOf(actorOf(res)), req.params.id, req.body));
    },
  );

  openapi.registerPath({
    ...common,
    method: 'post',
    path: '/admin/templates/{id}/test-send',
    summary: 'Enviar um teste para mim',
    description:
      'Envia a versão (ou o rascunho) com os exemplos para o e-mail da própria pessoa, do ' +
      'Autentica: nunca para outro destinatário. Passa pela fila normal, conta no consumo e ' +
      'fica marcado como teste. Limitado por pessoa e por dia. O SMS precisa de um telemóvel ' +
      'no perfil do Autentica, que ainda não o dá: é recusado (409).',
    request: { params: idParamsSchema, body: body(testSendBodySchema) },
    responses: {
      202: json(testSendResultSchema, 'Aceite para envio.'),
      ...adminProblems(),
      ...notFound,
      409: problemResponse('Sem e-mail ou telemóvel no perfil, ou sistema suspenso.'),
      429: problemResponse('Limite diário de envios de teste atingido.'),
    },
  });
  router.post(
    '/templates/:id/test-send',
    validate({ params: idParamsSchema, body: testSendBodySchema }),
    async (req, res) => {
      res.status(202).json(await templates.testSend(actorOf(res), req.params.id, req.body));
    },
  );

  // --- base templates -------------------------------------------------------------------

  openapi.registerPath({
    ...common,
    method: 'get',
    path: '/admin/base-templates',
    summary: 'Listar os modelos prontos a usar',
    description: 'Só de leitura; copiam-se para um sistema para serem usados.',
    responses: { 200: json(z.array(baseTemplateSchema), 'Os modelos base.'), ...adminProblems() },
  });
  router.get('/base-templates', async (_req, res) => {
    res.json(await templates.listBase());
  });

  openapi.registerPath({
    ...common,
    method: 'get',
    path: '/admin/base-templates/{key}/preview',
    summary: 'Pré-visualizar um modelo pronto a usar',
    description:
      'Com os valores de exemplo, como chegaria: SMS em GSM-7 com as partes, email no ' +
      'layout comum (com o nome e o logótipo de systemId, se indicado), cartão na aplicação.',
    request: { params: baseParamsSchema, query: templateQuerySchema },
    responses: {
      200: json(previewSchema, 'A pré-visualização.'),
      ...adminProblems(),
      404: problemResponse('O modelo base ou o sistema não existe.'),
    },
  });
  router.get(
    '/base-templates/:key/preview',
    validate({ params: baseParamsSchema, query: templateQuerySchema }),
    async (req, res) => {
      res.json(
        await templates.previewBase(scopeOf(actorOf(res)), req.params.key, req.query.systemId),
      );
    },
  );

  openapi.registerPath({
    ...common,
    method: 'post',
    path: '/admin/base-templates/{key}/copy',
    summary: 'Copiar um modelo pronto a usar para um sistema',
    description:
      'Cria um modelo do sistema (baseado neste) com a versão 1 em rascunho; publique-o ' +
      'para o usar. Alterações posteriores ao modelo base não chegam à cópia.',
    request: { params: baseParamsSchema, body: body(copyBaseSchema) },
    responses: {
      201: json(templateSchema, 'Copiado.'),
      ...adminProblems(),
      404: problemResponse('O modelo base não existe.'),
      409: problemResponse('O sistema já tem um modelo com esta chave.'),
    },
  });
  router.post(
    '/base-templates/:key/copy',
    validate({ params: baseParamsSchema, body: copyBaseSchema }),
    async (req, res) => {
      const copied = await templates.copyBase(actorOf(res), req.params.key, req.body);
      res.status(201).location(`templates/${copied.id}`).json(copied);
    },
  );
}
