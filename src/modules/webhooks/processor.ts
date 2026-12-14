/**
 * One run of a webhook job: one HTTP call for one dispatch (T1.6, ADR 0005).
 *
 *   1. Lock the dispatch row (FOR UPDATE NOWAIT) for the whole run, so two workers never
 *      call for the same dispatch at once; a second one is refused and retried later.
 *   2. Nothing to do unless it is still pending.
 *   3. Give up without calling if it is older than WEBHOOK_MAX_AGE_HOURS, or if the
 *      system has no signing secret (never send an unsigned webhook).
 *   4. Check the URL (SSRF guard), sign, POST, and store the attempt.
 *   5. 2xx: succeeded. Otherwise retry with back-off (pg-boss), until the attempts or the
 *      age run out: failed. A URL that is not allowed fails at once.
 *   6. Once a dispatch is finished, queue the next pending one of the same notification,
 *      in the same transaction: a notification's events go out in order.
 */
import type pg from 'pg';
import { withTransaction } from '../../db/transaction.js';
import type { Logger } from '../../logging/logger.js';
import type { WebhookJob, WebhookQueue } from '../../queue/webhook-queue.js';
import {
  PG_LOCK_NOT_AVAILABLE,
  type LockedDispatch,
  type WebhookRepository,
} from './repository.js';
import { decryptSecret, type MasterKey } from './secrets.js';
import type { WebhookSender } from './sender.js';
import { EVENT_ID_HEADER, SIGNATURE_HEADER, signatureHeader } from './signature.js';
import {
  resolveWebhookTarget,
  urlOrigin,
  WebhookUrlError,
  type Resolver,
  type UrlPolicy,
} from './url-guard.js';

/** The parts of a pg-boss job a run needs. */
export interface WebhookJobRun {
  id: string;
  data: WebhookJob;
  /** Runs of this job before this one (pg-boss). */
  retryCount: number;
  /** Runs allowed after the first (pg-boss). */
  retryLimit: number;
  signal: AbortSignal;
}

/** Thrown after the commit so pg-boss runs the job again after its back-off. */
export class WebhookRetryError extends Error {
  override readonly name = 'WebhookRetryError';
  constructor(readonly errorCode: string) {
    super(`webhook call to be retried: ${errorCode}`);
  }
}

/** Another worker holds the dispatch: pg-boss runs the job again later. */
export class WebhookBusyError extends Error {
  override readonly name = 'WebhookBusyError';
  constructor(dispatchId: string) {
    super(`webhook dispatch ${dispatchId} is being handled by another worker`);
  }
}

export type WebhookRunOutcome = 'succeeded' | 'failed' | 'skipped';

/** Error codes the dispatcher sets besides HTTP_<status> and the sender's. */
export const WEBHOOK_ERRORS = {
  maxAge: 'MAX_AGE',
  noSecret: 'NO_WEBHOOK_SECRET',
  workerLost: 'WORKER_LOST',
} as const;

/** What the receiving system gets. No content, no recipient (CLAUDE.md, rule 6). */
export interface WebhookPayload {
  notificationId: string;
  reference: string | null;
  channel: string;
  status: string;
  previousStatus: string | null;
  at: string;
  errorCode?: string;
  parts?: number;
}

export function webhookPayload(dispatch: LockedDispatch): WebhookPayload {
  return {
    notificationId: dispatch.notificationId,
    reference: dispatch.reference,
    channel: dispatch.channel,
    status: dispatch.newStatus,
    previousStatus: dispatch.previousStatus,
    at: dispatch.occurredAt.toISOString(),
    ...(dispatch.errorCode === null ? {} : { errorCode: dispatch.errorCode }),
    ...(dispatch.channel === 'sms' && dispatch.smsParts !== null
      ? { parts: dispatch.smsParts }
      : {}),
  };
}

export interface WebhookProcessorDeps {
  pool: pg.Pool;
  repository: WebhookRepository;
  queue: WebhookQueue;
  sender: WebhookSender;
  masterKey: MasterKey;
  policy: UrlPolicy;
  resolver?: Resolver;
  logger: Logger;
  maxAttempts: number;
  maxAgeHours: number;
  timeoutSeconds: number;
  /** Unix seconds for the signature; tests may fix it. */
  now?: () => Date;
}

export interface WebhookProcessor {
  /** Resolves when the job is done; throws when pg-boss should run it again. */
  process(job: WebhookJobRun): Promise<WebhookRunOutcome>;
  /** A job that reached the dead letter queue: fails its dispatch if still pending. */
  processDeadLetter(job: { id: string; data: WebhookJob }): Promise<void>;
}

export function webhookProcessor(deps: WebhookProcessorDeps): WebhookProcessor {
  const { repository, logger } = deps;
  const now = deps.now ?? (() => new Date());

  /** Queues the next pending dispatch of the notification, if any. */
  async function advance(client: pg.PoolClient, dispatch: LockedDispatch): Promise<void> {
    await repository.lockChain(client, dispatch.notificationId);
    const next = await repository.oldestPending(
      client,
      dispatch.notificationId,
      dispatch.dispatchId,
    );
    if (next !== null) {
      await deps.queue.enqueue(client, {
        dispatchId: next,
        notificationId: dispatch.notificationId,
      });
    }
  }

  async function finish(
    client: pg.PoolClient,
    dispatch: LockedDispatch,
    result: {
      status: 'succeeded' | 'failed';
      attempts: number;
      responseStatus: number | null;
      error: string | null;
      attemptedAt: Date | null;
    },
  ): Promise<void> {
    await repository.update(client, dispatch.dispatchId, {
      status: result.status,
      attempts: result.attempts,
      lastResponseStatus: result.responseStatus,
      lastError: result.error,
      lastAttemptAt: result.attemptedAt,
    });
    await advance(client, dispatch);
    const log = {
      dispatchId: dispatch.dispatchId,
      notificationId: dispatch.notificationId,
      channel: dispatch.channel,
      status: dispatch.newStatus,
      target: urlOrigin(dispatch.url),
      attempts: result.attempts,
      responseStatus: result.responseStatus,
      error: result.error,
    };
    if (result.status === 'succeeded') logger.info('webhook delivered', log);
    else logger.warn('webhook failed: gave up', log);
  }

  async function secretsFor(client: pg.PoolClient, systemId: string): Promise<string[]> {
    const rows = await repository.signingSecrets(client, systemId);
    return rows.map((row) => decryptSecret(deps.masterKey, systemId, row.prefix, row.encrypted));
  }

  return {
    async process(job) {
      const lastRun = job.retryCount >= job.retryLimit;
      let retryCode: string | undefined;

      const outcome = await withTransaction(
        deps.pool,
        async (client): Promise<WebhookRunOutcome> => {
          let dispatch: LockedDispatch | null;
          try {
            dispatch = await repository.lock(client, job.data.dispatchId, true);
          } catch (error) {
            if ((error as { code?: unknown }).code === PG_LOCK_NOT_AVAILABLE) {
              throw new WebhookBusyError(job.data.dispatchId);
            }
            throw error;
          }
          if (dispatch === null) {
            logger.error('webhook job for a dispatch that does not exist', {
              dispatchId: job.data.dispatchId,
              jobId: job.id,
            });
            return 'skipped';
          }
          if (dispatch.status !== 'pending') return 'skipped';

          const ageMs = now().getTime() - dispatch.createdAt.getTime();
          const tooOld = ageMs > deps.maxAgeHours * 3_600_000;
          if (tooOld) {
            await finish(client, dispatch, {
              status: 'failed',
              attempts: dispatch.attempts,
              responseStatus: null,
              error: WEBHOOK_ERRORS.maxAge,
              attemptedAt: null,
            });
            return 'failed';
          }

          const secrets = await secretsFor(client, dispatch.systemId);
          if (secrets.length === 0) {
            await finish(client, dispatch, {
              status: 'failed',
              attempts: dispatch.attempts,
              responseStatus: null,
              error: WEBHOOK_ERRORS.noSecret,
              attemptedAt: null,
            });
            return 'failed';
          }

          const attempt = dispatch.attempts + 1;
          const startedAt = now();
          const started = performance.now();
          let responseStatus: number | null = null;
          let error: string | null;
          let final = false;
          try {
            const target = await resolveWebhookTarget(dispatch.url, deps.policy, deps.resolver);
            const body = JSON.stringify(webhookPayload(dispatch));
            const timestamp = Math.floor(startedAt.getTime() / 1000);
            const response = await deps.sender({
              target,
              body,
              timeoutMs: deps.timeoutSeconds * 1000,
              signal: job.signal,
              headers: {
                'Content-Type': 'application/json; charset=utf-8',
                'User-Agent': 'Avisa-Webhooks/1.0',
                [EVENT_ID_HEADER]: dispatch.dispatchId,
                [SIGNATURE_HEADER]: signatureHeader(secrets, timestamp, body),
              },
            });
            if (response.kind === 'answered') {
              responseStatus = response.status;
              error =
                response.status >= 200 && response.status < 300
                  ? null
                  : `HTTP_${String(response.status)}`;
            } else {
              error = response.error;
            }
          } catch (caught) {
            if (!(caught instanceof WebhookUrlError)) throw caught;
            error = caught.code;
            final = !caught.retryable;
          }
          const durationMs = Math.max(0, Math.round(performance.now() - started));
          await repository.recordAttempt(client, {
            dispatchId: dispatch.dispatchId,
            attempt,
            startedAt,
            durationMs,
            responseStatus,
            error,
          });

          if (error === null) {
            await finish(client, dispatch, {
              status: 'succeeded',
              attempts: attempt,
              responseStatus,
              error: null,
              attemptedAt: startedAt,
            });
            return 'succeeded';
          }
          if (final || lastRun || attempt >= deps.maxAttempts) {
            await finish(client, dispatch, {
              status: 'failed',
              attempts: attempt,
              responseStatus,
              error,
              attemptedAt: startedAt,
            });
            return 'failed';
          }
          await repository.update(client, dispatch.dispatchId, {
            status: 'pending',
            attempts: attempt,
            lastResponseStatus: responseStatus,
            lastError: error,
            lastAttemptAt: startedAt,
          });
          retryCode = error;
          logger.info('webhook call will be retried', {
            dispatchId: dispatch.dispatchId,
            notificationId: dispatch.notificationId,
            target: urlOrigin(dispatch.url),
            attempt,
            responseStatus,
            error,
          });
          return 'skipped';
        },
      );

      if (retryCode !== undefined) throw new WebhookRetryError(retryCode);
      return outcome;
    },

    async processDeadLetter(job) {
      await withTransaction(deps.pool, async (client) => {
        const dispatch = await repository.lock(client, job.data.dispatchId, false);
        if (dispatch?.status !== 'pending') return;
        await finish(client, dispatch, {
          status: 'failed',
          attempts: dispatch.attempts,
          responseStatus: null,
          error: WEBHOOK_ERRORS.workerLost,
          attemptedAt: null,
        });
      });
    },
  };
}
