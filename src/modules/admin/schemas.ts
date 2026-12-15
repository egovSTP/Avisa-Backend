/**
 * Schemas shared by the admin API's modules (T4.1).
 */
import { z } from '../../http/zod.js';

export const uuidParam = z.uuid({ error: 'Tem de ser um identificador (UUID).' });

export const idParamsSchema = z.object({ id: uuidParam });

export const timestamp = z.iso.datetime().openapi({ example: '2026-12-18T10:30:00.000Z' });

/** An optional text field: blank becomes null (clears it). */
export const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max, `Até ${String(max)} caracteres.`)
    .nullable()
    .transform((value) => (value === null || value === '' ? null : value));

export const emailAddress = z
  .email({ error: 'Tem de ser um endereço de e-mail válido.' })
  .max(254)
  .transform((value) => value.toLowerCase())
  .openapi({ type: 'string', format: 'email' });

/** Query booleans come as text. */
export const queryBoolean = z
  .enum(['true', 'false'], { error: 'Tem de ser true ou false.' })
  .transform((value) => value === 'true');

export const profileSchema = z.enum(['admin', 'institution-manager']);

export const adminMeSchema = z
  .object({
    profile: profileSchema.openapi({
      description: 'admin: todas as instituições; institution-manager: só a sua.',
    }),
    institution: z
      .object({
        id: z.string(),
        name: z.string().nullable(),
        status: z.string().nullable(),
        known: z.boolean().openapi({
          description: 'false quando a instituição do token ainda não está na lista do Avisa.',
        }),
      })
      .nullable()
      .openapi({ description: 'A instituição do gestor; null para um administrador.' }),
    testSends: z.object({
      email: z.boolean().openapi({ description: 'O perfil tem e-mail para envios de teste.' }),
      sms: z.boolean().openapi({ description: 'O perfil tem telemóvel para envios de teste.' }),
      dailyLimit: z.int(),
    }),
  })
  .openapi('AdminMe');
