-- The delivery pipeline (T1.4).
--
-- delivery_events.applied: false for a provider update that arrived late and would move
-- a delivery backwards (e.g. "sent" after "delivered"). It is kept as history, but it
-- did not change the delivery's status and no webhook reports it.

-- AlterTable
ALTER TABLE "delivery_events" ADD COLUMN     "applied" BOOLEAN NOT NULL DEFAULT true;

-- Hand-written below.

-- The dead letter queue of the three delivery queues: a delivery job whose last run
-- ended without an outcome (its worker died or kept failing) lands here, and the
-- workers mark the delivery failed. The workers point the queues at it (updateQueue).
SELECT pgboss.create_queue('deliver-dead', '{"policy": "standard"}'::jsonb);
