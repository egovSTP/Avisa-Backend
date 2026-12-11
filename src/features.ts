/**
 * The feature modules the API mounts, in order. The server and the OpenAPI export
 * (scripts/export-openapi.ts) both build the list here, so the published document always
 * describes the routes the server actually has.
 */
import type { Feature } from './app.js';
import { ServiceUnavailableError } from './http/errors.js';
import { notificationsFeature } from './modules/notifications/routes.js';
import type { NotificationService } from './modules/notifications/service.js';

export interface FeatureDeps {
  notifications: NotificationService;
}

export function createFeatures(deps: FeatureDeps): readonly Feature[] {
  return [notificationsFeature(deps.notifications)];
}

/**
 * For tools that only need the routes described (the OpenAPI export): every service
 * call is refused. Their requests are refused before that anyway, by
 * refuseAllAuthenticators().
 */
export function documentationOnlyDeps(): FeatureDeps {
  const refuse = (): Promise<never> =>
    Promise.reject(new ServiceUnavailableError('Serviço indisponível neste processo.'));
  return { notifications: { submit: refuse, get: refuse } };
}
