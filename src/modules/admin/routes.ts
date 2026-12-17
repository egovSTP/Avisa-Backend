/**
 * The admin API (T4.1): what Avisa-Frontend's dashboard (T5.x) uses, under /admin,
 * behind the session cookie (ADR 0006). Not published on the PDI.
 *
 * Every route needs the admin or the institution-manager profile; the routes that change
 * senders, limits, keys, institutions or the suppression list are for admins only
 * (adminOnly, 403 for a manager). What a manager may read is limited to their
 * institution in the repositories (404 for the rest).
 *
 *   GET  /admin/me
 *   /admin/institutions          list, view, sync, default e-mail sender
 *   /admin/systems               list, view, create, update (status, senders, limits),
 *                                SMS senders, webhook secret, API keys
 *   /admin/sms-senders, /admin/email-senders, /admin/settings/default-email-sender
 *   /admin/templates, /admin/base-templates
 *   /admin/email-suppressions    search, remove
 *   /admin/notifications         search, view with events; send on behalf of a system,
 *                                and preview free text (T9.1)
 *   /admin/people                a person found by exact e-mail, for a send (T9.1)
 *   /admin/usage                 usage report, JSON or CSV (T4.2)
 *   /admin/overview              today at a glance, for the home page (T5.4)
 *   /admin/activity              deliveries over a period, for the home page's charts
 *   /admin/audit                 the audit log: who changed what (a manager: their institution)
 */
import type pg from 'pg';
import type { Feature } from '../../app.js';
import type { RoleConfig } from '../../auth/config.js';
import { registerInstitutionRoutes } from '../institutions/routes.js';
import { findInstitution } from '../institutions/repository.js';
import type { InstitutionSync } from '../institutions/sync.js';
import { registerAdminNotificationRoutes } from '../notifications/admin-routes.js';
import type { DashboardSends } from '../notifications/dashboard.js';
import { registerDashboardSendRoutes } from '../notifications/dashboard-routes.js';
import { registerPeopleRoutes } from '../people/routes.js';
import type { PeopleService } from '../people/service.js';
import { registerActivityRoutes } from '../activity/routes.js';
import { registerAuditRoutes } from '../audit/routes.js';
import { registerOverviewRoutes } from '../overview/routes.js';
import type { RecipientHashKey } from '../retention/recipient-hash.js';
import type { SenderAdminService } from '../senders/admin.js';
import { registerSenderRoutes } from '../senders/routes.js';
import { registerSuppressionRoutes } from '../suppressions/routes.js';
import { registerSystemRoutes } from '../systems/routes.js';
import type { SystemService } from '../systems/service.js';
import type { TemplateAdminService } from '../templates/admin.js';
import { registerTemplateRoutes } from '../templates/routes.js';
import type { LimitDefaults } from '../usage/limits.js';
import { registerUsageRoutes } from '../usage/routes.js';
import { institutionStatusOf } from '../institutions/sync.js';
import { ALL_INSTITUTIONS, actorOf, requireDashboardProfile } from './access.js';
import { ADMIN_SECURITY, ADMIN_TAG, adminProblems } from './openapi.js';
import { adminMeSchema } from './schemas.js';

export interface AdminDeps {
  pool: pg.Pool;
  roles: RoleConfig;
  institutions: InstitutionSync;
  systems: SystemService;
  senders: SenderAdminService;
  templates: TemplateAdminService;
  testSendDailyLimit: number;
  /** The default daily limits, for the systems near them (overview). */
  limits: LimitDefaults;
  /** Finds purged notifications by recipient; null: only those not yet purged. */
  recipientHashKey: RecipientHashKey | null;
  /** Sends from the dashboard (T9.1). */
  dashboardSends: DashboardSends;
  /** People by e-mail, for a send to their inbox (T9.1). */
  people: PeopleService;
}

export function adminFeature(deps: AdminDeps): Feature {
  return {
    basePath: '/admin',
    access: 'frontend',
    register(router, openapi) {
      router.use(
        requireDashboardProfile(deps.roles, {
          institutionActive: async (id) =>
            institutionStatusOf(await findInstitution(deps.pool, ALL_INSTITUTIONS, id)) ===
            'active',
        }),
      );

      openapi.registerPath({
        method: 'get',
        path: '/admin/me',
        tags: [ADMIN_TAG],
        summary: 'O meu perfil no painel',
        description: 'O perfil e a instituição de quem tem sessão, para o painel.',
        security: ADMIN_SECURITY,
        responses: {
          200: {
            description: 'O perfil.',
            content: { 'application/json': { schema: adminMeSchema } },
          },
          ...adminProblems(),
        },
      });
      router.get('/me', async (_req, res) => {
        const actor = actorOf(res);
        let institution = null;
        if (actor.institutionId !== null) {
          const found = await findInstitution(deps.pool, ALL_INSTITUTIONS, actor.institutionId);
          institution = {
            id: actor.institutionId,
            name: found?.name ?? null,
            status: found?.status ?? null,
            known: found !== null,
          };
        }
        res.json({
          profile: actor.profile,
          institution,
          testSends: {
            email: actor.email !== null && deps.testSendDailyLimit > 0,
            // Autentica gives no phone number (yet).
            sms: false,
            dailyLimit: deps.testSendDailyLimit,
          },
        });
      });

      registerInstitutionRoutes(router, openapi, {
        pool: deps.pool,
        sync: deps.institutions,
        senders: deps.senders,
      });
      registerSystemRoutes(router, openapi, { pool: deps.pool, systems: deps.systems });
      registerSenderRoutes(router, openapi, deps.senders);
      registerTemplateRoutes(router, openapi, deps.templates);
      registerSuppressionRoutes(router, openapi, { pool: deps.pool });
      registerAdminNotificationRoutes(router, openapi, {
        pool: deps.pool,
        recipientHashKey: deps.recipientHashKey,
      });
      registerDashboardSendRoutes(router, openapi, deps.dashboardSends);
      registerPeopleRoutes(router, openapi, deps.people);
      registerUsageRoutes(router, openapi, { pool: deps.pool });
      registerOverviewRoutes(router, openapi, { pool: deps.pool, limits: deps.limits });
      registerActivityRoutes(router, openapi, { pool: deps.pool });
      registerAuditRoutes(router, openapi, { pool: deps.pool });
    },
  };
}
