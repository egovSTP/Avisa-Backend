/**
 * /admin/sms-senders, /admin/email-senders and /admin/settings/default-email-sender
 * (T4.1). Admins only. An e-mail sender carries the reference of its SMTP credential,
 * never the secret.
 */
import type { Router } from 'express';
import { NotFoundError } from '../../http/errors.js';
import { problemResponse, type OpenAPIRegistry } from '../../http/openapi.js';
import { z } from '../../http/zod.js';
import { validate } from '../../middleware/validate.js';
import { actorOf, adminOnly } from '../admin/access.js';
import { ADMIN_SECURITY, ADMIN_TAG, adminProblems } from '../admin/openapi.js';
import {
  emailAddress,
  idParamsSchema,
  optionalText,
  timestamp,
  uuidParam,
} from '../admin/schemas.js';
import type { SenderAdminService } from './admin.js';

const smsSenderSchema = z
  .object({
    id: z.uuid(),
    name: z.string().openapi({ description: 'O Sender ID, como registado na Unitel.' }),
    active: z.boolean(),
    systemCount: z.int(),
    createdAt: timestamp,
    updatedAt: timestamp,
  })
  .openapi('SmsSender');

const createSmsSenderSchema = z
  .strictObject({
    name: z
      .string()
      .trim()
      .regex(
        /^[A-Za-z0-9][A-Za-z0-9 .-]{0,10}$/,
        'Até 11 letras, algarismos, espaços, pontos ou hífenes.',
      )
      .openapi({ example: 'AVISA' }),
    active: z.boolean().optional(),
  })
  .openapi('CreateSmsSender');

const setActiveSchema = z.strictObject({ active: z.boolean() }).openapi('SetSenderActive');

const credentialRef = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9][A-Za-z0-9_./-]{0,99}$/, 'Use letras, algarismos, _ . / - (até 100).')
  .openapi({
    description:
      'Onde está a credencial SMTP (chave do cofre ou prefixo de variáveis). Nunca o segredo.',
    example: 'SMTP',
  });

const emailSenderSchema = z
  .object({
    id: z.uuid(),
    address: z.string(),
    displayName: z.string().nullable(),
    credentialRef: z.string(),
    active: z.boolean(),
    isDefault: z.boolean().openapi({ description: 'É o remetente predefinido do Avisa.' }),
    createdAt: timestamp,
    updatedAt: timestamp,
  })
  .openapi('EmailSender');

const createEmailSenderSchema = z
  .strictObject({
    address: emailAddress,
    displayName: optionalText(100).optional(),
    credentialRef,
    active: z.boolean().optional(),
  })
  .openapi('CreateEmailSender');

const updateEmailSenderSchema = z
  .strictObject({
    displayName: optionalText(100).optional(),
    credentialRef: credentialRef.optional(),
    active: z.boolean().optional(),
  })
  .refine((body) => Object.keys(body).length > 0, { error: 'Indique pelo menos um campo.' })
  .openapi('UpdateEmailSender');

const defaultEmailSenderBodySchema = z
  .strictObject({ emailSenderId: uuidParam })
  .openapi('DefaultEmailSender');

export function registerSenderRoutes(
  router: Router,
  openapi: OpenAPIRegistry,
  senders: SenderAdminService,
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

  // --- SMS --------------------------------------------------------------------------------

  openapi.registerPath({
    ...common,
    method: 'get',
    path: '/admin/sms-senders',
    summary: 'Listar remetentes SMS',
    responses: {
      200: json(z.array(smsSenderSchema), 'Os remetentes.'),
      ...adminProblems({ write: true }),
    },
  });
  router.get('/sms-senders', adminOnly(), async (_req, res) => {
    res.json(await senders.listSmsSenders());
  });

  openapi.registerPath({
    ...common,
    method: 'post',
    path: '/admin/sms-senders',
    summary: 'Registar um remetente SMS',
    description: 'Um Sender ID já registado na Unitel.',
    request: { body: body(createSmsSenderSchema) },
    responses: {
      201: json(smsSenderSchema, 'Registado.'),
      ...adminProblems({ write: true }),
      409: problemResponse('Já existe.'),
    },
  });
  router.post(
    '/sms-senders',
    adminOnly(),
    validate({ body: createSmsSenderSchema }),
    async (req, res) => {
      res.status(201).json(await senders.createSmsSender(actorOf(res), req.body));
    },
  );

  openapi.registerPath({
    ...common,
    method: 'patch',
    path: '/admin/sms-senders/{id}',
    summary: 'Ativar ou desativar um remetente SMS',
    request: { params: idParamsSchema, body: body(setActiveSchema) },
    responses: {
      200: json(smsSenderSchema, 'Alterado.'),
      ...adminProblems({ write: true }),
      404: problemResponse('Não existe.'),
    },
  });
  router.patch(
    '/sms-senders/:id',
    adminOnly(),
    validate({ params: idParamsSchema, body: setActiveSchema }),
    async (req, res) => {
      res.json(await senders.setSmsSenderActive(actorOf(res), req.params.id, req.body.active));
    },
  );

  // --- e-mail -------------------------------------------------------------------------------

  openapi.registerPath({
    ...common,
    method: 'get',
    path: '/admin/email-senders',
    summary: 'Listar remetentes de e-mail',
    responses: {
      200: json(z.array(emailSenderSchema), 'Os remetentes.'),
      ...adminProblems({ write: true }),
    },
  });
  router.get('/email-senders', adminOnly(), async (_req, res) => {
    res.json(await senders.listEmailSenders());
  });

  openapi.registerPath({
    ...common,
    method: 'post',
    path: '/admin/email-senders',
    summary: 'Registar um remetente de e-mail',
    description: 'Num dos domínios permitidos (avisa.gov.st por omissão).',
    request: { body: body(createEmailSenderSchema) },
    responses: {
      201: json(emailSenderSchema, 'Registado.'),
      ...adminProblems({ write: true }),
      409: problemResponse('Já existe.'),
    },
  });
  router.post(
    '/email-senders',
    adminOnly(),
    validate({ body: createEmailSenderSchema }),
    async (req, res) => {
      res.status(201).json(await senders.createEmailSender(actorOf(res), req.body));
    },
  );

  openapi.registerPath({
    ...common,
    method: 'patch',
    path: '/admin/email-senders/{id}',
    summary: 'Alterar um remetente de e-mail',
    description: 'O endereço não muda. O remetente predefinido do Avisa não pode ser desativado.',
    request: { params: idParamsSchema, body: body(updateEmailSenderSchema) },
    responses: {
      200: json(emailSenderSchema, 'Alterado.'),
      ...adminProblems({ write: true }),
      404: problemResponse('Não existe.'),
      409: problemResponse('É o remetente predefinido do Avisa.'),
    },
  });
  router.patch(
    '/email-senders/:id',
    adminOnly(),
    validate({ params: idParamsSchema, body: updateEmailSenderSchema }),
    async (req, res) => {
      res.json(await senders.updateEmailSender(actorOf(res), req.params.id, req.body));
    },
  );

  // --- Avisa's default -------------------------------------------------------------------

  openapi.registerPath({
    ...common,
    method: 'get',
    path: '/admin/settings/default-email-sender',
    summary: 'Remetente de e-mail predefinido do Avisa',
    responses: {
      200: json(emailSenderSchema, 'O remetente.'),
      ...adminProblems({ write: true }),
      404: problemResponse('Não está definido.'),
    },
  });
  router.get('/settings/default-email-sender', adminOnly(), async (_req, res) => {
    const sender = await senders.defaultEmailSender();
    if (sender === null)
      throw new NotFoundError('O Avisa não tem remetente de e-mail predefinido.');
    res.json(sender);
  });

  openapi.registerPath({
    ...common,
    method: 'put',
    path: '/admin/settings/default-email-sender',
    summary: 'Mudar o remetente de e-mail predefinido do Avisa',
    description: 'Usado quando nem o sistema nem a instituição têm remetente. Tem de estar ativo.',
    request: { body: body(defaultEmailSenderBodySchema) },
    responses: { 200: json(emailSenderSchema, 'Mudado.'), ...adminProblems({ write: true }) },
  });
  router.put(
    '/settings/default-email-sender',
    adminOnly(),
    validate({ body: defaultEmailSenderBodySchema }),
    async (req, res) => {
      res.json(await senders.setDefaultEmailSender(actorOf(res), req.body.emailSenderId));
    },
  );
}
