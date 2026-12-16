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

const REQUIRED = {
  pdiBaseUrl: 'E2E_PDI_BASE_URL',
  pdiTokenUrl: 'E2E_PDI_TOKEN_URL',
  pdiConsumerKey: 'E2E_PDI_CONSUMER_KEY',
  pdiConsumerSecret: 'E2E_PDI_CONSUMER_SECRET',
  systemAApiKey: 'E2E_SYSTEM_A_API_KEY',
  systemBApiKey: 'E2E_SYSTEM_B_API_KEY',
  autenticaTokenUrl: 'E2E_AUTENTICA_TOKEN_URL',
  portalClientId: 'E2E_PORTAL_CLIENT_ID',
  portalClientSecret: 'E2E_PORTAL_CLIENT_SECRET',
  userUsername: 'E2E_USER_USERNAME',
  userPassword: 'E2E_USER_PASSWORD',
} as const;

export function e2eConfig(env: NodeJS.ProcessEnv = process.env): E2eConfig {
  const missing = Object.values(REQUIRED).filter((name) => (env[name] ?? '') === '');
  if (missing.length > 0) {
    throw new Error(`the e2e suite needs ${missing.join(', ')} (docs/pdi.md)`);
  }
  const value = (name: string) => env[name] ?? '';
  const budget = Number(env.E2E_DELIVERY_BUDGET_MS ?? '2000');
  if (!Number.isInteger(budget) || budget <= 0) {
    throw new Error('E2E_DELIVERY_BUDGET_MS must be a whole number of milliseconds');
  }
  return {
    pdiBaseUrl: value(REQUIRED.pdiBaseUrl).replace(/\/+$/, ''),
    pdiTokenUrl: value(REQUIRED.pdiTokenUrl),
    pdiConsumerKey: value(REQUIRED.pdiConsumerKey),
    pdiConsumerSecret: value(REQUIRED.pdiConsumerSecret),
    systemAApiKey: value(REQUIRED.systemAApiKey),
    systemBApiKey: value(REQUIRED.systemBApiKey),
    autenticaTokenUrl: value(REQUIRED.autenticaTokenUrl),
    portalClientId: value(REQUIRED.portalClientId),
    portalClientSecret: value(REQUIRED.portalClientSecret),
    userUsername: value(REQUIRED.userUsername),
    userPassword: value(REQUIRED.userPassword),
    deliveryBudgetMs: budget,
  };
}
