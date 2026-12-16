/**
 * Request and response schemas of /admin/systems (T4.1).
 */
import { z } from '../../http/zod.js';
import { emailAddress, optionalText, timestamp, uuidParam } from '../admin/schemas.js';

const SYSTEM_STATUSES = ['active', 'suspended', 'retired'] as const;

const systemName = z
  .string()
  .regex(
    /^[a-z0-9][a-z0-9-]{1,62}$/,
    'Use 2 a 63 letras minúsculas, algarismos e hífenes, começando por letra ou algarismo.',
  )
  .openapi({ example: 'govpay', description: 'Identificador estável, usado nos registos.' });

const limit = z
  .int('Tem de ser um número inteiro.')
  .min(0, 'Não pode ser negativo.')
  .max(10_000_000)
  .nullable();

const webhookUrl = z
  .url({ protocol: /^https?$/, error: 'Tem de ser um URL http(s) válido.' })
  .max(2_048)
  .nullable();

const logoUrl = z
  .url({ protocol: /^https$/, error: 'Tem de ser um URL https válido.' })
  .max(2_048)
  .nullable();

/** Each institution once, in a stable order (the audit diff compares lists). */
const institutionIds = z
  .array(z.string().trim().min(1, 'Indique o identificador.').max(200), {
    error: 'Tem de ser uma lista de identificadores de instituições.',
  })
  .max(500, 'No máximo 500 instituições.')
  .transform((ids) => [...new Set(ids)].sort());

const writableFields = {
  autenticaClientId: z
    .string()
    .trim()
    .regex(/^[\x21-\x7E]{1,255}$/, 'Indique o clientId do Autentica, sem espaços.')
    .nullable()
    .openapi({
      description:
        'O clientId do cliente do sistema no Autentica (Keycloak). Os seus perfis (roles de ' +
        'cliente) são os grupos a que o sistema pode enviar; null: não envia a grupos.',
      example: 'govpay',
    }),
  groupInstitutionIds: institutionIds.openapi({
    description:
      'Instituições, além da sua, a cujos grupos o sistema pode enviar. Substitui a lista ' +
      'anterior; [] retira todas as autorizações.',
  }),
  displayName: z.string().trim().min(1, 'Indique um nome.').max(100, 'Até 100 caracteres.'),
  wso2ApplicationId: optionalText(200).openapi({
    description: 'A aplicação do sistema no PDI (WSO2), só como referência.',
  }),
  wso2ClientId: optionalText(200).openapi({ description: 'O consumer key dessa aplicação.' }),
  webhookUrl: webhookUrl.openapi({ description: 'Recebe as mudanças de estado (webhooks).' }),
  emailSenderOverrideId: uuidParam.nullable().openapi({
    description: 'Remetente de e-mail próprio; null usa o da instituição ou o do Avisa.',
  }),
  emailReplyTo: emailAddress.nullable(),
  emailLogoUrl: logoUrl.openapi({ description: 'Logótipo no cabeçalho dos e-mails (https).' }),
  smsDailyLimit: limit.openapi({
    description:
      'Partes de SMS por dia (UTC), enviadas ou em fila, somando todos os remetentes; ' +
      'null usa o limite predefinido do Avisa.',
  }),
  emailDailyLimit: limit.openapi({
    description: 'E-mails por dia (UTC), enviados ou em fila; null usa o predefinido.',
  }),
  requestsPerMinuteLimit: limit.openapi({
    description: 'Notificações aceites por minuto; null usa o predefinido.',
  }),
  recipientHourlyLimit: limit.openapi({
    description:
      'Notificações para o mesmo destinatário (telemóvel, e-mail ou utilizador) por hora; ' +
      'null usa o predefinido.',
  }),
};

export const createSystemBodySchema = z
  .strictObject({
    name: systemName,
    institutionId: z.string().trim().min(1).max(200),
    displayName: writableFields.displayName,
    wso2ApplicationId: writableFields.wso2ApplicationId.optional(),
    wso2ClientId: writableFields.wso2ClientId.optional(),
    webhookUrl: writableFields.webhookUrl.optional(),
    emailSenderOverrideId: writableFields.emailSenderOverrideId.optional(),
    emailReplyTo: writableFields.emailReplyTo.optional(),
    emailLogoUrl: writableFields.emailLogoUrl.optional(),
    smsDailyLimit: writableFields.smsDailyLimit.optional(),
    emailDailyLimit: writableFields.emailDailyLimit.optional(),
    requestsPerMinuteLimit: writableFields.requestsPerMinuteLimit.optional(),
    recipientHourlyLimit: writableFields.recipientHourlyLimit.optional(),
    autenticaClientId: writableFields.autenticaClientId.optional(),
    groupInstitutionIds: writableFields.groupInstitutionIds.optional(),
  })
  .openapi('CreateSystem');

export const updateSystemBodySchema = z
  .strictObject({
    institutionId: z.string().trim().min(1).max(200).optional(),
    status: z.enum(SYSTEM_STATUSES).optional().openapi({
      description: 'active envia; suspended recusa pedidos (403); retired é definitivo.',
    }),
    defaultSmsSenderId: uuidParam.nullable().optional().openapi({
      description: 'Um dos remetentes SMS atribuídos ao sistema.',
    }),
    displayName: writableFields.displayName.optional(),
    wso2ApplicationId: writableFields.wso2ApplicationId.optional(),
    wso2ClientId: writableFields.wso2ClientId.optional(),
    webhookUrl: writableFields.webhookUrl.optional(),
    emailSenderOverrideId: writableFields.emailSenderOverrideId.optional(),
    emailReplyTo: writableFields.emailReplyTo.optional(),
    emailLogoUrl: writableFields.emailLogoUrl.optional(),
    smsDailyLimit: writableFields.smsDailyLimit.optional(),
    emailDailyLimit: writableFields.emailDailyLimit.optional(),
    requestsPerMinuteLimit: writableFields.requestsPerMinuteLimit.optional(),
    recipientHourlyLimit: writableFields.recipientHourlyLimit.optional(),
    autenticaClientId: writableFields.autenticaClientId.optional(),
    groupInstitutionIds: writableFields.groupInstitutionIds.optional(),
  })
  .refine((body) => Object.keys(body).length > 0, { error: 'Indique pelo menos um campo.' })
  .openapi('UpdateSystem');

export const systemQuerySchema = z.object({
  institutionId: z.string().max(200).optional(),
  status: z.enum(SYSTEM_STATUSES).optional(),
  search: z.string().trim().min(1).max(100).optional(),
});

const smsSenderRef = z.object({ id: z.uuid(), name: z.string(), active: z.boolean() });
const emailSenderRef = z.object({ id: z.uuid(), address: z.string(), active: z.boolean() });

export const systemSummarySchema = z
  .object({
    id: z.uuid(),
    name: z.string(),
    displayName: z.string(),
    status: z.enum(SYSTEM_STATUSES),
    institution: z.object({ id: z.string(), name: z.string(), status: z.string() }),
    smsSenders: z
      .array(smsSenderRef)
      .openapi({ description: 'Os remetentes SMS atribuídos ao sistema, por nome.' }),
    defaultSmsSender: smsSenderRef.nullable(),
    effectiveEmailSender: emailSenderRef
      .extend({ source: z.enum(['system', 'institution', 'avisa']) })
      .nullable()
      .openapi({
        description:
          'O remetente dos e-mails do sistema quando o pedido não indica outro: o do sistema, ' +
          'senão o da instituição, senão o do Avisa (o primeiro ativo).',
      }),
    createdAt: timestamp,
    updatedAt: timestamp,
  })
  .openapi('SystemSummary');

export const systemSchema = systemSummarySchema
  .extend({
    institutionId: z.string(),
    wso2ApplicationId: z.string().nullable(),
    wso2ClientId: z.string().nullable(),
    webhookUrl: z.string().nullable(),
    defaultSmsSenderId: z.uuid().nullable(),
    emailSenderOverrideId: z.uuid().nullable(),
    emailReplyTo: z.string().nullable(),
    emailLogoUrl: z.string().nullable(),
    smsDailyLimit: z.int().nullable(),
    emailDailyLimit: z.int().nullable(),
    requestsPerMinuteLimit: z.int().nullable(),
    recipientHourlyLimit: z.int().nullable(),
    autenticaClientId: z.string().nullable(),
    groupInstitutionIds: z.array(z.string()),
    emailSenderOverride: emailSenderRef.nullable(),
  })
  .openapi('System');

export const assignSmsSenderBodySchema = z
  .strictObject({
    default: z.boolean().default(false).openapi({ description: 'Passa a ser o predefinido.' }),
  })
  .openapi('AssignSmsSender');

export const systemSmsSenderParamsSchema = z.object({ id: uuidParam, smsSenderId: uuidParam });

export const rotateSecretBodySchema = z
  .strictObject({
    graceHours: z
      .int('Tem de ser um número inteiro de horas.')
      .min(0)
      .max(720)
      .default(24)
      .openapi({ description: 'Horas em que o segredo anterior continua a assinar (0 a 720).' }),
  })
  .openapi('RotateWebhookSecret');

export const webhookSecretSchema = z
  .object({
    prefix: z.string(),
    createdAt: timestamp,
    expiresAt: timestamp.nullable().openapi({ description: 'null: o segredo atual.' }),
  })
  .openapi('WebhookSecret');

export const issuedWebhookSecretSchema = webhookSecretSchema
  .extend({
    secret: z.string().openapi({ description: 'Mostrado só agora: o Avisa guarda-o cifrado.' }),
  })
  .openapi('IssuedWebhookSecret');

export const issueApiKeyBodySchema = z
  .strictObject({
    label: z.string().trim().min(1, 'Indique uma descrição.').max(100, 'Até 100 caracteres.'),
    expiresAt: z.iso
      .datetime({ offset: true, error: 'Tem de ser uma data e hora ISO 8601.' })
      .optional()
      .transform((value) => (value === undefined ? undefined : new Date(value))),
  })
  .openapi('IssueApiKey');

export const apiKeySchema = z
  .object({
    id: z.uuid(),
    prefix: z.string(),
    label: z.string(),
    state: z.enum(['active', 'expired', 'revoked']),
    createdAt: timestamp,
    expiresAt: timestamp.nullable(),
    lastUsedAt: timestamp.nullable(),
    revokedAt: timestamp.nullable(),
  })
  .openapi('ApiKey');

export const issuedApiKeySchema = apiKeySchema
  .extend({
    key: z.string().openapi({ description: 'Mostrada só agora: o Avisa guarda apenas o hash.' }),
  })
  .openapi('IssuedApiKey');

export const apiKeyParamsSchema = z.object({ id: uuidParam, keyId: uuidParam });
