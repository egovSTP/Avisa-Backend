import { z } from '../../http/zod.js';

export const checkStatusSchema = z.enum(['up', 'down']);

export const liveResponseSchema = z.object({ status: z.literal('ok') }).openapi('LiveResponse');

export const readyResponseSchema = z
  .object({
    status: z.literal('ok'),
    checks: z
      .record(z.string(), checkStatusSchema)
      .openapi({ example: { database: 'up', queue: 'up' } }),
  })
  .openapi('ReadyResponse');
