/**
 * One run of a delivery job: one provider attempt for one delivery (ADR 0001).
 *
 *   1. Lock the delivery row (FOR NO KEY UPDATE NOWAIT) in a transaction held for the whole
 *      run. A second worker on the same delivery (a job that expired and was retried
 *      while the first worker was still busy) is refused at once and retried later: a
 *      delivery is never handed to its provider by two workers at the same time. A
 *      worker that dies releases the lock with its connection.
 *   2. Nothing to do unless it is still queued: a repeated job is harmless.
 *   3. An earlier attempt already got a provider reference: poll instead of sending
 *      again (T2.3). Otherwise send.
 *      The handler gets the transaction (SendOptions.db): the inbox (T6.1) writes its item
 *      with it, so the item commits with its 'delivered'.
 *   4. The outcome goes through the state machine in the same transaction. 'retry'
 *      keeps it queued and throws after the commit, so pg-boss runs the job again after
 *      its back-off (exponential, with jitter). On the last attempt 'retry' becomes
 *      'failed' with the last error code, unless the provider may have taken the
 *      message (an ambiguous answer, or one with a reference): that one is left queued
 *      with AWAITING_DELIVERY_REPORT. An ambiguous answer is counted in
 *      ambiguous_attempts, which the handler reads before sending again.
 *      'throttled' (e-mail refused for the provider's hourly cap, T3.2) is about the
 *      provider, not the message: no attempt is counted and no transition is made (the
 *      delivery stays queued, only its last error code is recorded), and
 *      DeliveryThrottledError is thrown after the commit, so the e-mail loop cools the
 *      gate down and reschedules the job. It is never 'failed', even on the last run.
 *
 * A confidential notification's content is sealed (T9.2): it is opened here, under the
 * delivery's lock, right before the handler is called, and never stored opened. A key this
 * worker does not have (CONTENT_ENCRYPTION_KEY unset, or a previous key removed too early)
 * or a ciphertext that does not open is an attempt to retry (CONTENT_KEY_UNAVAILABLE),
 * counted, so it ends failed once the attempts run out; an operator can replay it once the
 * key is back (ADR 0008).
 *
 * The attempt counter only counts attempts that finished: a run cut short by a crash
 * rolls back. pg-boss counts every run (job.retryCount), so a delivery whose worker keeps
 * dying still ends: its job reaches the dead letter queue and processDeadLetter() fails it.
 */
import type pg from 'pg';
import type {
  ChannelHandler,
  ChannelHandlers,
  DeliveryToSend,
  HandlerResult,
} from '../../channels/handler.js';
import { withTransaction } from '../../db/transaction.js';
import type { Logger } from '../../logging/logger.js';
import {
  aad,
  ContentKeyUnavailableError,
  open,
  type ContentKeyring,
} from '../confidential/content-cipher.js';
import type { DeliveryChannel, DeliveryJob } from '../../queue/delivery-queue.js';
import type { DeliveryMetrics } from './metrics.js';
import {
  PG_LOCK_NOT_AVAILABLE,
  type DeliveryRepository,
  type LockedDelivery,
} from './repository.js';
import type { DeliveryStateMachine, TransitionResult } from './state-machine.js';

/** The parts of a pg-boss job a run needs. */
export interface DeliveryJobRun {
  id: string;
  data: DeliveryJob;
  /** Runs of this job before this one (pg-boss). */
  retryCount: number;
  /** Runs allowed after the first (pg-boss). */
  retryLimit: number;
  signal: AbortSignal;
  /**
   * Called right before the handler is asked to send or poll, so the caller knows whether
   * this run reached the provider. Not called when the run does nothing or waits.
   */
  onProviderCall?: () => void;
}

/** Thrown after the commit when the provider refused for its rate cap: run again later. */
export class DeliveryThrottledError extends Error {
  override readonly name = 'DeliveryThrottledError';
  constructor(readonly errorCode: string) {
    super(`delivery throttled by the provider: ${errorCode}`);
  }
}

/** Thrown after the commit so pg-boss runs the job again after its back-off. */
export class DeliveryRetryError extends Error {
  override readonly name = 'DeliveryRetryError';
  constructor(readonly errorCode: string) {
    super(`delivery attempt to be retried: ${errorCode}`);
  }
}

/** Another worker holds the delivery: pg-boss runs the job again later. */
export class DeliveryBusyError extends Error {
  override readonly name = 'DeliveryBusyError';
  constructor(deliveryId: string) {
    super(`delivery ${deliveryId} is being handled by another worker`);
  }
}

export type RunOutcome =
  | 'sent'
  | 'delivered'
  | 'failed'
  /** Not queued (already handled) or not found: nothing done. */
  | 'skipped'
  /** Accepted by the provider earlier, no way to poll: left for a delivery report. */
  | 'unconfirmed';

/** Error codes the worker itself sets. */
export const WORKER_ERRORS = {
  handlerError: 'HANDLER_ERROR',
  contentPurged: 'CONTENT_PURGED',
  workerLost: 'WORKER_LOST',
  providerError: 'PROVIDER_ERROR',
  noPoll: 'AWAITING_DELIVERY_REPORT',
  contentKeyUnavailable: 'CONTENT_KEY_UNAVAILABLE',
} as const;

export interface ProcessorDeps {
  pool: pg.Pool;
  repository: DeliveryRepository;
  stateMachine: DeliveryStateMachine;
  handlers: ChannelHandlers;
  metrics: DeliveryMetrics;
  logger: Logger;
  /** Provider attempts per delivery, per channel. */
  maxAttempts: Readonly<Record<DeliveryChannel, number>>;
  /**
   * How long a delivery its provider accepted waits for proof of delivery or failure,
   * per channel, in milliseconds (T2.3). A channel left out has no window: nothing is
   * recorded when its deliveries stay unconfirmed.
   */
  confirmationWindowMs?: Readonly<Partial<Record<DeliveryChannel, number>>>;
  /** Opens confidential content (T9.2); null or absent: it cannot be delivered. */
  contentKeyring?: ContentKeyring | null;
}

export interface DeliveryProcessor {
  /** Resolves when the job is done; throws when pg-boss should run it again. */
  process(job: DeliveryJobRun): Promise<RunOutcome>;
  /** A job that reached the dead letter queue: fails its delivery if still queued. */
  processDeadLetter(job: { id: string; data: DeliveryJob }): Promise<void>;
}

function hasContentFor(delivery: LockedDelivery): boolean {
  const { content } = delivery;
  switch (delivery.channel) {
    case 'sms':
      return content.smsText !== null;
    case 'email':
      return content.emailSubject !== null;
    case 'inapp':
      return content.inappBody !== null;
  }
}

/** The sealed content as the notification service sealed it (NewContent). */
interface SealedContent {
  smsText: string | null;
  emailSubject: string | null;
  emailText: string | null;
  emailHtml: string | null;
  inappTitle: string | null;
  inappBody: string | null;
  inappLink: string | null;
}

const text = (value: unknown): string | null => (typeof value === 'string' ? value : null);

export function deliveryProcessor(deps: ProcessorDeps): DeliveryProcessor {
  const { repository, stateMachine, handlers, metrics, logger } = deps;

  /**
   * Opens a confidential delivery's content into delivery.content. False when it cannot
   * be opened (logged, without the cause: it could quote what it failed on).
   */
  function openSealed(delivery: LockedDelivery): boolean {
    if (delivery.sealed === null) return true;
    let value: unknown;
    try {
      value = open(
        deps.contentKeyring ?? null,
        aad.notification(delivery.notificationId),
        delivery.sealed,
      );
    } catch (error) {
      if (!(error instanceof ContentKeyUnavailableError)) throw error;
      logger.error('confidential content cannot be opened', {
        deliveryId: delivery.deliveryId,
        keyId: delivery.sealed.keyId,
        reason: error.message,
        alert: 'content-key',
      });
      return false;
    }
    const content = (value ?? {}) as Partial<Record<keyof SealedContent, unknown>>;
    // Only this channel's part: the SMS and e-mail handlers never see the message itself.
    const { channel } = delivery;
    delivery.content = {
      smsText: channel === 'sms' ? text(content.smsText) : null,
      emailSubject: channel === 'email' ? text(content.emailSubject) : null,
      emailText: channel === 'email' ? text(content.emailText) : null,
      emailHtml: channel === 'email' ? text(content.emailHtml) : null,
      inappTitle: channel === 'inapp' ? text(content.inappTitle) : null,
      inappBody: channel === 'inapp' ? text(content.inappBody) : null,
      inappLink: channel === 'inapp' ? text(content.inappLink) : null,
    };
    return true;
  }

  /** A handler that throws is an attempt to retry; its error is logged, redacted. */
  async function call(
    handler: ChannelHandler,
    kind: 'send' | 'poll',
    delivery: DeliveryToSend,
    signal: AbortSignal,
    db: pg.PoolClient,
  ): Promise<HandlerResult> {
    try {
      if (kind === 'send') return await handler.send(delivery, { signal, db });
      if (handler.poll === undefined) {
        throw new Error(`the ${delivery.channel} handler cannot poll`);
      }
      return await handler.poll(delivery, { signal, db });
    } catch (error) {
      logger.warn('channel handler failed', {
        deliveryId: delivery.deliveryId,
        channel: delivery.channel,
        call: kind,
        error,
      });
      return { outcome: 'retry', errorCode: WORKER_ERRORS.handlerError };
    }
  }

  return {
    async process(job) {
      const { deliveryId, channel } = job.data;
      const handler = handlers[channel];
      if (handler === undefined) throw new Error(`no handler for the ${channel} channel`);
      const lastRun = job.retryCount >= job.retryLimit;
      const windowMs = deps.confirmationWindowMs?.[channel];
      const confirmBy = windowMs === undefined ? null : new Date(Date.now() + windowMs);
      const results: TransitionResult[] = [];
      let retryCode: string | undefined;
      let throttledCode: string | undefined;
      let afterCommit: (() => void) | undefined;

      const outcome = await withTransaction(deps.pool, async (client): Promise<RunOutcome> => {
        let delivery: LockedDelivery | null;
        try {
          delivery = await repository.lockForSend(client, deliveryId);
        } catch (error) {
          if ((error as { code?: unknown }).code === PG_LOCK_NOT_AVAILABLE) {
            throw new DeliveryBusyError(deliveryId);
          }
          throw error;
        }
        if (delivery === null) {
          logger.error('delivery job for a delivery that does not exist', {
            deliveryId,
            jobId: job.id,
          });
          return 'skipped';
        }
        if (delivery.status !== 'queued') return 'skipped';

        let result: HandlerResult;
        let countAttempt: boolean;
        if (delivery.providerReference !== null) {
          // The provider accepted an earlier attempt: sending again could send twice.
          if (handler.poll === undefined) {
            await repository.recordRetry(client, deliveryId, {
              errorCode: WORKER_ERRORS.noPoll,
              providerRef: null,
              countAttempt: false,
              confirmBy,
            });
            logger.warn('delivery accepted earlier and not confirmed; waiting for a report', {
              deliveryId,
              channel,
            });
            return 'unconfirmed';
          }
          countAttempt = false;
          job.onProviderCall?.();
          result = await call(handler, 'poll', delivery, job.signal, client);
        } else if (!openSealed(delivery)) {
          // Counted: without the key it would never end otherwise.
          countAttempt = true;
          result = { outcome: 'retry', errorCode: WORKER_ERRORS.contentKeyUnavailable };
        } else if (!delivery.hasContent || !hasContentFor(delivery)) {
          countAttempt = false;
          result = { outcome: 'failed', errorCode: WORKER_ERRORS.contentPurged };
        } else {
          countAttempt = true;
          job.onProviderCall?.();
          result = await call(handler, 'send', delivery, job.signal, client);
        }

        if (result.outcome === 'throttled') {
          // The provider's own cap, not this message: stays queued, no attempt counted, and
          // never failed, even on the last run.
          const errorCode = result.errorCode ?? WORKER_ERRORS.providerError;
          await repository.recordRetry(client, deliveryId, {
            errorCode,
            providerRef: null,
            countAttempt: false,
          });
          throttledCode = errorCode;
          return 'skipped';
        }
        if (result.outcome === 'retry') {
          const errorCode = result.errorCode ?? WORKER_ERRORS.providerError;
          const attempts = delivery.attempts + (countAttempt ? 1 : 0);
          const exhausted = attempts >= deps.maxAttempts[channel] || lastRun;
          if (!exhausted) {
            await repository.recordRetry(client, deliveryId, {
              errorCode,
              providerRef: result.providerRef ?? null,
              countAttempt,
              ambiguous: result.ambiguous === true,
            });
            retryCode = errorCode;
            return 'skipped';
          }
          if (!countAttempt) {
            // Polling ran out of runs: it was accepted, so it is not failed. A delivery
            // report (T2.3) settles it.
            await repository.recordRetry(client, deliveryId, {
              errorCode,
              providerRef: null,
              countAttempt: false,
              confirmBy,
            });
            return 'unconfirmed';
          }
          if (result.ambiguous === true || result.providerRef !== undefined) {
            // The provider may have taken it: 'failed' would report a failure we did not
            // get (rule 3). Left queued for a delivery report (T2.3) or an operator.
            await repository.recordRetry(client, deliveryId, {
              errorCode: WORKER_ERRORS.noPoll,
              providerRef: result.providerRef ?? null,
              countAttempt,
              ambiguous: result.ambiguous === true,
              confirmBy,
            });
            logger.warn('delivery out of attempts with an unknown outcome; waiting for a report', {
              deliveryId,
              channel,
              errorCode,
            });
            return 'unconfirmed';
          }
        }
        // Out of attempts, 'retry' ends as 'failed' with the last error code.
        const to = result.outcome === 'retry' ? 'failed' : result.outcome;
        const errorCode =
          to === 'failed' ? (result.errorCode ?? WORKER_ERRORS.providerError) : null;

        const transition = await stateMachine.transitionIn(client, {
          deliveryId,
          to,
          providerRef: result.providerRef ?? null,
          providerStatus: result.providerStatus ?? null,
          errorCode,
          parts: result.parts ?? null,
          countAttempt,
          confirmBy,
        });
        results.push(transition);
        if (transition.kind !== 'applied') return 'skipped';
        afterCommit = result.afterCommit;
        return to;
      });

      stateMachine.publish(results);
      if (afterCommit !== undefined) {
        try {
          afterCommit();
        } catch (error) {
          logger.error('after-commit step of a delivery failed', { deliveryId, channel, error });
        }
      }
      if (throttledCode !== undefined) {
        logger.info('delivery held back by the provider rate limit', {
          deliveryId,
          channel,
          errorCode: throttledCode,
        });
        throw new DeliveryThrottledError(throttledCode);
      }
      if (retryCode !== undefined) {
        metrics.increment(channel, 'retries');
        logger.info('delivery attempt will be retried', {
          deliveryId,
          channel,
          errorCode: retryCode,
          run: job.retryCount + 1,
        });
        throw new DeliveryRetryError(retryCode);
      }
      return outcome;
    },

    async processDeadLetter(job) {
      const result = await stateMachine.transition({
        deliveryId: job.data.deliveryId,
        to: 'failed',
        errorCode: WORKER_ERRORS.workerLost,
        onlyFrom: 'queued',
      });
      if (result.kind === 'applied') {
        logger.warn('delivery failed: its job ran out of runs without an outcome', {
          deliveryId: job.data.deliveryId,
          channel: job.data.channel,
          jobId: job.id,
        });
      }
    },
  };
}
