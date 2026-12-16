/**
 * The Institutions API (API de Consulta de Instituições 1.0.0), through the PDI: the
 * directory of active institutions that Avisa caches (T4.1). Read only.
 *
 * Each call carries two credentials: a bearer token from Autentica (client credentials
 * with the PDI application's consumer key and secret) and the partner API key in
 * x-api-key. The token is reused until shortly before it expires, and fetched again once
 * if the PDI refuses it.
 *
 * Nothing secret is ever logged or put in an error message: not the token, the key, the
 * consumer secret, nor the response bodies.
 */
import { z } from 'zod';
import type { Env } from '../../config/env.js';

export interface InstitutionApiConfig {
  baseUrl: string;
  tokenUrl: string;
  consumerKey: string;
  consumerSecret: string;
  apiKey: string;
  timeoutMs: number;
}

/** The configuration from the environment, or null when the three credentials are not set. */
export function institutionApiConfigFromEnv(env: Env): InstitutionApiConfig | null {
  const { INSTITUTION_API_KEY, PDI_CONSUMER_KEY, PDI_CONSUMER_SECRET } = env;
  if (
    INSTITUTION_API_KEY === undefined ||
    PDI_CONSUMER_KEY === undefined ||
    PDI_CONSUMER_SECRET === undefined
  ) {
    return null;
  }
  const issuer = env.AUTENTICA_ISSUER.replace(/\/+$/, '');
  return {
    baseUrl: env.INSTITUTION_API_URL.replace(/\/+$/, ''),
    tokenUrl: env.INSTITUTION_API_TOKEN_URL ?? `${issuer}/protocol/openid-connect/token`,
    consumerKey: PDI_CONSUMER_KEY,
    consumerSecret: PDI_CONSUMER_SECRET,
    apiKey: INSTITUTION_API_KEY,
    timeoutMs: env.INSTITUTION_API_TIMEOUT_SECONDS * 1_000,
  };
}

/** One institution as Avisa keeps it. */
export interface SourceInstitution {
  id: string;
  name: string;
  status: string;
  codeUg: string | null;
  ministryName: string | null;
}

export interface InstitutionSource {
  /** Every active institution, all pages read. */
  listAll(): Promise<SourceInstitution[]>;
}

/** The API could not be read; reason is safe to log (no secret, no body). */
export class InstitutionApiError extends Error {
  constructor(
    readonly reason: string,
    options?: { cause?: unknown },
  ) {
    super(`Institutions API: ${reason}`, options);
    this.name = 'InstitutionApiError';
  }
}

/** Largest page the API serves. */
export const PAGE_LIMIT = 100;
/** A runaway guard: 100 000 institutions is far beyond São Tomé and Príncipe's State. */
const MAX_PAGES = 1_000;

const optionalText = z
  .string()
  .nullish()
  .transform((value) =>
    value === undefined || value === null || value.trim() === '' ? null : value.trim(),
  );

const institutionSchema = z.object({
  id: z.string().trim().min(1).max(200),
  name: z.string().trim().min(1).max(500),
  // The API answers ACTIVE; Avisa keeps statuses in lower case (active, inactive).
  status: z
    .string()
    .trim()
    .min(1)
    .max(50)
    .transform((value) => value.toLowerCase()),
  codeUG: optionalText,
  ministryName: optionalText,
});

const pageSchema = z.object({
  success: z.literal(true),
  data: z.object({
    data: z.array(z.unknown()),
    meta: z.object({
      page: z.number().int(),
      limit: z.number().int(),
      total: z.number().int().min(0),
      totalPages: z.number().int().min(0),
    }),
  }),
});

const tokenSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().positive().optional(),
});

type Fetch = typeof fetch;

export function institutionApiClient(
  config: InstitutionApiConfig,
  options: { fetch?: Fetch; now?: () => number } = {},
): InstitutionSource {
  const doFetch = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  let token: { value: string; renewAt: number } | undefined;

  async function call(url: string, init: RequestInit, what: string): Promise<Response> {
    try {
      return await doFetch(url, { ...init, signal: AbortSignal.timeout(config.timeoutMs) });
    } catch (error) {
      const timedOut = error instanceof Error && error.name === 'TimeoutError';
      throw new InstitutionApiError(timedOut ? `${what} timed out` : `${what} unreachable`, {
        cause: error,
      });
    }
  }

  async function accessToken(): Promise<string> {
    if (token !== undefined && now() < token.renewAt) return token.value;
    const basic = Buffer.from(`${config.consumerKey}:${config.consumerSecret}`).toString('base64');
    const response = await call(
      config.tokenUrl,
      {
        method: 'POST',
        headers: {
          Authorization: `Basic ${basic}`,
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: 'grant_type=client_credentials',
      },
      'token endpoint',
    );
    if (!response.ok) {
      throw new InstitutionApiError(`token endpoint answered ${String(response.status)}`);
    }
    const parsed = tokenSchema.safeParse(await response.json().catch(() => null));
    if (!parsed.success) throw new InstitutionApiError('token endpoint gave no access token');
    // Renew 30 s early (or after 60 s when no lifetime is given).
    const lifetimeMs = (parsed.data.expires_in ?? 90) * 1_000;
    token = { value: parsed.data.access_token, renewAt: now() + Math.max(lifetimeMs - 30_000, 0) };
    return token.value;
  }

  async function getPage(page: number): Promise<z.infer<typeof pageSchema>['data']> {
    const url = `${config.baseUrl}/api/v1/partner/institutions?page=${String(page)}&limit=${String(PAGE_LIMIT)}`;
    for (let attempt = 1; ; attempt += 1) {
      const response = await call(
        url,
        {
          headers: {
            Authorization: `Bearer ${await accessToken()}`,
            'x-api-key': config.apiKey,
            Accept: 'application/json',
          },
        },
        'institutions list',
      );
      if (response.status === 401 && attempt === 1) {
        // An expired or revoked token: one more try with a new one. A bad API key fails again.
        token = undefined;
        continue;
      }
      if (!response.ok) {
        throw new InstitutionApiError(
          `institutions list answered ${String(response.status)} on page ${String(page)}`,
        );
      }
      const parsed = pageSchema.safeParse(await response.json().catch(() => null));
      if (!parsed.success) {
        throw new InstitutionApiError(
          `institutions list page ${String(page)} is not as documented`,
        );
      }
      return parsed.data.data;
    }
  }

  return {
    async listAll() {
      const byId = new Map<string, SourceInstitution>();
      let total = 0;
      let totalPages = 1;
      for (let page = 1; page <= totalPages; page += 1) {
        if (page > MAX_PAGES) throw new InstitutionApiError('too many pages');
        const { data, meta } = await getPage(page);
        if (page === 1) {
          total = meta.total;
          totalPages = meta.totalPages;
        }
        for (const [index, item] of data.entries()) {
          const parsed = institutionSchema.safeParse(item);
          if (!parsed.success) {
            throw new InstitutionApiError(
              `institution ${String(index + 1)} of page ${String(page)} is not as documented`,
            );
          }
          const { id, name, status, codeUG, ministryName } = parsed.data;
          byId.set(id, { id, name, status, codeUg: codeUG, ministryName });
        }
      }
      // The list changed while it was read (an institution added or removed between
      // pages): better no refresh than a wrong one. The next run tries again.
      if (byId.size !== total) {
        throw new InstitutionApiError(
          `read ${String(byId.size)} institutions but the API reported ${String(total)}`,
        );
      }
      return [...byId.values()];
    },
  };
}
