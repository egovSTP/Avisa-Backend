/**
 * The staging end-to-end suite's configuration (T8.3, docs/pdi.md "End-to-end suite"):
 * environment variables only, never committed. A missing one fails the run with its name,
 * so a half-configured run never passes by skipping.
 */

export interface E2eConfig {
  /** avisa/1.0.0 on the PDI, e.g. https://api-pdi.gov.st/avisa/1.0.0 */
  pdiBaseUrl: string;
  /** The PDI token endpoint, for the test application's client credentials. */
  pdiTokenUrl: string;
  pdiConsumerKey: string;
  pdiConsumerSecret: string;
  /** The portal's system: its autentica_client_id is portalClientId. */
  systemAApiKey: string;
  /** Another system, whose items portal A must never see. */
  systemBApiKey: string;
  /** Autentica's token endpoint (/realms/<realm>/protocol/openid-connect/token). */
  autenticaTokenUrl: string;
  portalClientId: string;
  portalClientSecret: string;
  userUsername: string;
  userPassword: string;
  /** How long an item may take from POST /notifications to the stream. Default 2000. */
  deliveryBudgetMs: number;
}

/**
 * Reads each variable by name; the names are passed to need() rather than kept in a map
 * of field to name, which secret scanners take for a key and its value.
 */
export function e2eConfig(env: NodeJS.ProcessEnv = process.env): E2eConfig {
  const missing: string[] = [];
  const need = (name: string): string => {
    const value = env[name] ?? '';
    if (value === '') missing.push(name);
    return value;
  };
  const config: E2eConfig = {
    pdiBaseUrl: need('E2E_PDI_BASE_URL').replace(/\/+$/, ''),
    pdiTokenUrl: need('E2E_PDI_TOKEN_URL'),
    pdiConsumerKey: need('E2E_PDI_CONSUMER_KEY'),
    pdiConsumerSecret: need('E2E_PDI_CONSUMER_SECRET'),
    systemAApiKey: need('E2E_SYSTEM_A_API_KEY'),
    systemBApiKey: need('E2E_SYSTEM_B_API_KEY'),
    autenticaTokenUrl: need('E2E_AUTENTICA_TOKEN_URL'),
    portalClientId: need('E2E_PORTAL_CLIENT_ID'),
    portalClientSecret: need('E2E_PORTAL_CLIENT_SECRET'),
    userUsername: need('E2E_USER_USERNAME'),
    userPassword: need('E2E_USER_PASSWORD'),
    deliveryBudgetMs: Number(env.E2E_DELIVERY_BUDGET_MS ?? '2000'),
  };
  if (missing.length > 0) {
    throw new Error(`the e2e suite needs ${missing.join(', ')} (docs/pdi.md)`);
  }
  if (!Number.isInteger(config.deliveryBudgetMs) || config.deliveryBudgetMs <= 0) {
    throw new Error('E2E_DELIVERY_BUDGET_MS must be a whole number of milliseconds');
  }
  return config;
}
