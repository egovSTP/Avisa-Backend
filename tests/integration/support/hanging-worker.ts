/**
 * A delivery worker that hangs inside the provider call, run as a child process by
 * deliveries.int.test.ts so the test can kill it mid-job (SIGKILL): its connections drop
 * and its job stays active, exactly as when a real worker process dies.
 *
 * Input (environment): DATABASE_URL, WORKER_CONFIG (DeliveryWorkerConfig as JSON).
 * Output (stdout): "READY" once working, then "SENDING <deliveryId>" for each job taken.
 */
import { fakeChannelHandlers } from '../../../src/channels/fake.js';
import { createPool } from '../../../src/db/pool.js';
import { createLogger } from '../../../src/logging/logger.js';
import { deliveryEventBus } from '../../../src/modules/deliveries/events.js';
import { deliveryMetrics } from '../../../src/modules/deliveries/metrics.js';
import { deliveryProcessor } from '../../../src/modules/deliveries/processor.js';
import { pgDeliveryRepository } from '../../../src/modules/deliveries/repository.js';
import { deliveryStateMachine } from '../../../src/modules/deliveries/state-machine.js';
import { createQueueRuntime } from '../../../src/queue/boss.js';
import {
  startDeliveryWorkers,
  type DeliveryWorkerConfig,
} from '../../../src/queue/delivery-workers.js';

const databaseUrl = process.env.DATABASE_URL ?? '';
const config = JSON.parse(process.env.WORKER_CONFIG ?? '{}') as DeliveryWorkerConfig;
const logger = createLogger({ level: 'error', service: 'hanging-worker' });

const pool = createPool({ databaseUrl, applicationName: 'avisa-hanging-worker', logger });
const runtime = createQueueRuntime({
  databaseUrl,
  applicationName: 'avisa-hanging-worker-queue',
  logger,
});
const metrics = deliveryMetrics();
const processor = deliveryProcessor({
  pool,
  repository: pgDeliveryRepository(),
  stateMachine: deliveryStateMachine({
    pool,
    events: deliveryEventBus(logger),
    metrics,
    logger,
  }),
  handlers: fakeChannelHandlers({
    decide: (delivery) => {
      process.stdout.write(`SENDING ${delivery.deliveryId}\n`);
      return new Promise(() => undefined); // never answers
    },
  }),
  metrics,
  logger,
  maxAttempts: { sms: 3, email: 3, inapp: 3 },
});

runtime.start();
const boss = await runtime.started();
await startDeliveryWorkers(boss, processor, config, logger);
process.stdout.write('READY\n');
