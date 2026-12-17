import { z } from '../../http/zod.js';

/**
 * returnTo is not validated here on purpose: any value is accepted and an unsafe one
 * becomes "/" (src/auth/return-to.ts), so a bad link still ends in a login.
 */
export const loginQuerySchema = z.object({
  returnTo: z.string().optional().openapi({
    description: 'Caminho relativo no Avisa-Frontend para onde voltar depois do login.',
    example: '/envios',
  }),
});

/** From Autentica, checked by openid-client; declared for the OpenAPI document only. */
export const callbackQuerySchema = z.object({
  code: z.string().optional(),
  state: z.string().optional(),
  iss: z.string().optional(),
  session_state: z.string().optional(),
  error: z.string().optional(),
  error_description: z.string().optional(),
});

export const profileSchema = z.enum(['admin', 'institution-manager']);
export type Profile = z.infer<typeof profileSchema>;

export const currentUserSchema = z
  .object({
    name: z.string().nullable().openapi({ description: 'Nome, do Autentica.' }),
    email: z.string().nullable().openapi({ description: 'E-mail, do Autentica.' }),
    institution: z
      .object({
        id: z.string(),
        name: z.string().nullable(),
        status: z.enum(['active', 'inactive', 'unknown']).openapi({
          description:
            'A instituição no Avisa (sincronizada do Autentica): active, inactive ou unknown ' +
            '(o Avisa não a conhece). Um gestor só tem acesso ao painel com uma instituição active.',
        }),
      })
      .nullable()
      .openapi({ description: 'A instituição do token, quando a pessoa tem uma.' }),
    profiles: z.array(profileSchema).openapi({
      description:
        'Perfis no Avisa: admin (administradores do INIC) e institution-manager (gestores ' +
        'de uma instituição; só valem com uma instituição ativa no Avisa). Vazio: sem ' +
        'acesso ao painel.',
    }),
  })
  .strict()
  .openapi('CurrentUser', {
    example: {
      name: 'Ana Costa',
      email: 'ana.costa@financas.gov.st',
      institution: { id: 'inst-financas', name: 'Ministério das Finanças', status: 'active' },
      profiles: ['institution-manager'],
    },
  });
export type CurrentUser = z.infer<typeof currentUserSchema>;

export const logoutResponseSchema = z
  .object({
    logoutUrl: z
      .string()
      .nullable()
      .openapi({
        description:
          'Para onde levar o navegador: o end_session_endpoint do Autentica, para terminar ' +
          'também a sessão lá. null quando o Autentica não está disponível; a sessão no ' +
          'Avisa terminou na mesma.',
      }),
  })
  .strict()
  .openapi('LogoutResponse');

export const backchannelLogoutFormSchema = z.object({
  logout_token: z.string().openapi({
    description: 'Logout token (JWT) assinado pelo Autentica (OpenID Connect Back-Channel Logout).',
  }),
});
