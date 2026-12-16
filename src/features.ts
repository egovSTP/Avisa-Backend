/**
 * The feature modules the API mounts, in order. The server and the OpenAPI export
 * (scripts/export-openapi.ts) both build the list here, so the published document always
 * describes the routes the server actually has.
 */
import type { Feature } from './app.js';
import { ServiceUnavailableError } from './http/errors.js';
import { adminFeature, type AdminDeps } from './modules/admin/routes.js';
import { meFeature } from './modules/inbox/routes.js';
import type { MeInboxService } from './modules/inbox/service.js';
import type { InboxStreams } from './modules/inbox/stream.js';
import { notificationsFeature } from './modules/notifications/routes.js';
import type { NotificationService } from './modules/notifications/service.js';

export interface FeatureDeps {
  notifications: NotificationService;
  /** The admin API (T4.1). Absent in tests that only drive the exposed API. */
  admin?: AdminDeps;
  /** The /me API (T6.3). Absent in tests that do not drive it. */
  inbox?: MeInboxService;
  /** Real time on /me (T6.4); without it GET /me/notifications/stream is not mounted. */
  inboxStreams?: InboxStreams;
}

export function createFeatures(deps: FeatureDeps): readonly Feature[] {
  return [
    notificationsFeature(deps.notifications),
    ...(deps.admin === undefined ? [] : [adminFeature(deps.admin)]),
    ...(deps.inbox === undefined ? [] : [meFeature(deps.inbox, deps.inboxStreams)]),
  ];
}

/**
 * Anything at all, every call of which is refused: for dependencies that are only
 * reached when a request is served.
 */
function refusing(): never {
  const refuse = (): Promise<never> =>
    Promise.reject(new ServiceUnavailableError('Serviço indisponível neste processo.'));
  const proxy: unknown = new Proxy(refuse, {
    get: (_target, property) => (property === 'then' ? undefined : proxy),
    apply: refuse,
  });
  return proxy as never;
}

/**
 * For tools that only need the routes described (the OpenAPI export): every service
 * call is refused. Their requests are refused before that anyway, by
 * refuseAllAuthenticators().
 */
export function documentationOnlyDeps(): FeatureDeps {
  return {
    notifications: refusing(),
    admin: {
      pool: refusing(),
      roles: { admin: '', institutionManager: '' },
      institutions: refusing(),
      systems: refusing(),
      senders: refusing(),
      templates: refusing(),
      testSendDailyLimit: 0,
      limits: refusing(),
      recipientHashKey: null,
      dashboardSends: refusing(),
      people: refusing(),
    },
    inbox: refusing(),
    inboxStreams: refusing(),
  };
}
