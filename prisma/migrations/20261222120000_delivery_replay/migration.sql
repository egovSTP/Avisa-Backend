-- T4.4: an operator may replay a failed delivery the provider never took (ADR 0008).
-- The failed -> queued change is recorded as a delivery event of this kind.
ALTER TYPE "delivery_event_kind" ADD VALUE 'replayed';
