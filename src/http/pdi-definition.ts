/**
 * The API definition published on the PDI (WSO2 API Manager) as avisa/1.0.0, built from
 * Avisa's own OpenAPI document (T4.4, docs/pdi.md).
 *
 * Two groups of resources go on the PDI: /notifications, for State systems, and /me (T8.3),
 * for the portals' own backends: their proxies call it server to server with the system's
 * X-API-Key and the person's X-User-Token (ADR 0004, src/auth/me-auth.ts). /admin and
 * /auth stay off it (Avisa-Frontend calls them directly), and so do /health, /metrics and
 * /openapi.json. On the PDI each operation is secured with an application token
 * (x-auth-type: Application); the headers of the operation's API-key security requirement
 * (X-API-Key, and X-User-Token on /me) become required header parameters, which WSO2 passes
 * through to the backend unchanged. The session cookie alternative is dropped. Components
 * no remaining operation uses are dropped, so the Developer Portal shows nothing of the
 * admin API.
 *
 * The X-PDI-Gateway-Secret header is not in the definition: the PDI team adds it with an
 * "Add Header" policy, its value from the vault (docs/pdi.md).
 */

export const PDI_API_NAME = 'Avisa';
export const PDI_API_CONTEXT = '/avisa';
export const PDI_API_VERSION = '1.0.0';
/** Paths the PDI publishes: the exposed API and the portals' inbox (T8.3). */
export const PDI_PATH_PREFIXES = ['/notifications', '/me'] as const;
export const API_KEY_SCHEME = 'ApiKey';

type Json = Record<string, unknown>;

export interface PdiDefinitionOptions {
  /** Avisa's address as the PDI gateway reaches it (the internal load balancer). */
  productionEndpoint: string;
  sandboxEndpoint?: string;
  /** WSO2 throttling tier per operation. Default Unlimited: the subscription tier limits. */
  throttlingTier?: string;
}

const METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'];

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Every "#/components/<kind>/<name>" referenced anywhere inside value. */
function collectRefs(value: unknown, into: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) collectRefs(item, into);
  } else if (isObject(value)) {
    for (const [key, item] of Object.entries(value)) {
      if (key === '$ref' && typeof item === 'string' && item.startsWith('#/components/')) {
        into.add(item);
      } else {
        collectRefs(item, into);
      }
    }
  }
}

/** Keeps only the components reachable from the kept paths (following refs inside components). */
function pruneComponents(paths: Json, components: Json): Json {
  const seen = new Set<string>();
  const pending = new Set<string>();
  collectRefs(paths, pending);
  while (pending.size > 0) {
    const [ref] = pending;
    if (ref === undefined) break;
    pending.delete(ref);
    if (seen.has(ref)) continue;
    seen.add(ref);
    const [, , kind = '', name = ''] = ref.split('/');
    const target = (components[kind] as Json | undefined)?.[name];
    const found = new Set<string>();
    collectRefs(target, found);
    for (const next of found) if (!seen.has(next)) pending.add(next);
  }
  const pruned: Json = {};
  for (const [kind, entries] of Object.entries(components)) {
    if (kind === 'securitySchemes' || !isObject(entries)) continue;
    const kept = Object.fromEntries(
      Object.entries(entries).filter(([name]) => seen.has(`#/components/${kind}/${name}`)),
    );
    if (Object.keys(kept).length > 0) pruned[kind] = kept;
  }
  return pruned;
}

/** A security scheme sent as a header, as a required header parameter. */
function headerParameter(schemeName: string, scheme: unknown): Json {
  if (!isObject(scheme) || scheme.type !== 'apiKey' || scheme.in !== 'header') {
    throw new Error(`security scheme ${schemeName} is not a header`);
  }
  return {
    name: scheme.name,
    in: 'header',
    required: true,
    ...(typeof scheme.description === 'string' ? { description: scheme.description } : {}),
    schema: { type: 'string' },
  };
}

/**
 * The published paths (/notifications, /me), each operation secured as on the PDI: the
 * API-key requirement's headers as header parameters, the session cookie dropped.
 */
function publishedPaths(openapi: Json, throttlingTier: string): Json {
  const paths = isObject(openapi.paths) ? openapi.paths : {};
  const components = isObject(openapi.components) ? openapi.components : {};
  const schemes = isObject(components.securitySchemes) ? components.securitySchemes : {};

  const kept: Json = {};
  for (const [path, item] of Object.entries(paths)) {
    if (!PDI_PATH_PREFIXES.some((prefix) => path === prefix || path.startsWith(`${prefix}/`))) {
      continue;
    }
    if (!isObject(item)) continue;
    const out: Json = {};
    for (const [key, value] of Object.entries(item)) {
      if (!METHODS.includes(key) || !isObject(value)) {
        out[key] = value;
        continue;
      }
      const security = Array.isArray(value.security) ? (value.security as Json[]) : [];
      // The one way in through the PDI: the requirement with the API key (and, on /me, the
      // person's token). Others (the session cookie) are not reachable from the gateway.
      const requirement = security.find((s) => isObject(s) && API_KEY_SCHEME in s);
      if (requirement === undefined) {
        throw new Error(`${key.toUpperCase()} ${path} is not secured by the API key`);
      }
      const operation = { ...value };
      delete operation.security;
      const parameters = Array.isArray(operation.parameters)
        ? (operation.parameters as Json[])
        : [];
      const headers = [
        API_KEY_SCHEME,
        ...Object.keys(requirement).filter((name) => name !== API_KEY_SCHEME),
      ].map((name) => headerParameter(name, schemes[name]));
      out[key] = {
        ...operation,
        parameters: [...headers, ...parameters],
        // Application tokens of the PDI; WSO2 adds its own OAuth2 scheme on import.
        'x-auth-type': 'Application',
        'x-throttling-tier': throttlingTier,
      };
    }
    kept[path] = out;
  }
  return kept;
}

/** The OpenAPI document of avisa/1.0.0 for the PDI. Throws if a published path is missing. */
export function pdiDefinition(openapi: Json, options: PdiDefinitionOptions): Json {
  const components = isObject(openapi.components) ? openapi.components : {};
  const kept = publishedPaths(openapi, options.throttlingTier ?? 'Unlimited');
  for (const prefix of PDI_PATH_PREFIXES) {
    if (!Object.keys(kept).some((path) => path === prefix || path.startsWith(`${prefix}/`))) {
      throw new Error(`the OpenAPI document has no ${prefix} path`);
    }
  }

  const info = isObject(openapi.info) ? openapi.info : {};
  const endpoints = (url: string) => ({ urls: [url.replace(/\/+$/, '')], type: 'http' });
  return {
    openapi: openapi.openapi,
    info: { ...info, title: PDI_API_NAME, version: PDI_API_VERSION },
    'x-wso2-basePath': `${PDI_API_CONTEXT}/${PDI_API_VERSION}`,
    'x-wso2-production-endpoints': endpoints(options.productionEndpoint),
    ...(options.sandboxEndpoint === undefined
      ? {}
      : { 'x-wso2-sandbox-endpoints': endpoints(options.sandboxEndpoint) }),
    paths: kept,
    components: pruneComponents(kept, components),
  };
}

/**
 * What other systems integrate with, for Swagger UI at /docs/integracao: the same paths
 * and schemas as on the PDI, without WSO2's import settings. Unlike pdiDefinition it does
 * not throw when a path is missing (an app built with only some features).
 */
export function integrationDefinition(openapi: Json): Json {
  const components = isObject(openapi.components) ? openapi.components : {};
  const kept = publishedPaths(openapi, 'Unlimited');
  const info = isObject(openapi.info) ? openapi.info : {};
  return {
    openapi: openapi.openapi,
    info: {
      ...info,
      title: `${PDI_API_NAME} — integração`,
      version: PDI_API_VERSION,
      description:
        'O que os sistemas do Estado e os portais usam, através da PDI (avisa/1.0.0): ' +
        'X-API-Key em todos os pedidos e, em /me, X-User-Token com o token do Autentica ' +
        'da pessoa. Na PDI acresce o token da aplicação subscrita.',
    },
    paths: kept,
    components: pruneComponents(kept, components),
  };
}
