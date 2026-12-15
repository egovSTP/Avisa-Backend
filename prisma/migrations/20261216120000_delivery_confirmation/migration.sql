-- Delivery confirmation (T2.3).
--
-- delivery_events.kind: 'status_change' (every event so far) or 'unconfirmed'. An
-- unconfirmed event records that a delivery's confirmation window ended without proof of
-- delivery or failure. The status stays as it was (from_status = to_status), so it is
-- applied = false: it changed nothing and no webhook reports it.
--
-- deliveries.next_attempt_at, unused for deliveries until now, holds the end of that
-- window for a delivery the provider accepted (sent, or queued with
-- AWAITING_DELIVERY_REPORT). The existing (status, next_attempt_at) index serves the sweep.

-- CreateEnum
CREATE TYPE "delivery_event_kind" AS ENUM ('status_change', 'unconfirmed');

-- AlterTable
ALTER TABLE "delivery_events" ADD COLUMN     "kind" "delivery_event_kind" NOT NULL DEFAULT 'status_change';

-- Hand-written below.

-- A status change changes the status; an unconfirmed event keeps it and changes nothing.
ALTER TABLE "delivery_events" DROP CONSTRAINT "delivery_events_is_change";
ALTER TABLE "delivery_events"
  ADD CONSTRAINT "delivery_events_is_change"
    CHECK ("kind" <> 'status_change' OR "from_status" IS DISTINCT FROM "to_status"),
  ADD CONSTRAINT "delivery_events_unconfirmed_keeps_status"
    CHECK ("kind" <> 'unconfirmed' OR ("from_status" = "to_status" AND NOT "applied"));
