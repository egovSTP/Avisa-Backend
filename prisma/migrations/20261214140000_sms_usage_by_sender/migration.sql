-- T2.2: SMS usage per day, per system, institution and Sender ID.
--
-- Unitel opens one account per Sender ID (docs/providers/unitel/review.md) and bills each
-- account, so SMS usage needs the sender as well as the system and the institution. It
-- moves out of usage_daily (which keeps e-mails) into sms_usage_daily, so that there is one
-- place to count it. Nothing wrote the old columns yet.
--
-- A row is incremented in the same transaction as the delivery's first move out of
-- queued into sent (or straight to delivered): the moment the provider accepted it.
-- day is that moment's date in UTC.

ALTER TABLE "usage_daily"
  DROP CONSTRAINT "usage_daily_counters_not_negative",
  DROP CONSTRAINT "usage_daily_parts_cover_messages";
ALTER TABLE "usage_daily" DROP COLUMN "sms_messages", DROP COLUMN "sms_parts";
ALTER TABLE "usage_daily"
  ADD CONSTRAINT "usage_daily_counters_not_negative" CHECK ("emails" >= 0);

CREATE TABLE "sms_usage_daily" (
    "day" DATE NOT NULL,
    "system_id" UUID NOT NULL,
    "institution_id" TEXT NOT NULL,
    "sms_sender_id" UUID NOT NULL,
    "messages" INTEGER NOT NULL DEFAULT 0,
    "parts" INTEGER NOT NULL DEFAULT 0,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sms_usage_daily_pkey" PRIMARY KEY ("day","system_id","institution_id","sms_sender_id")
);

CREATE INDEX "sms_usage_daily_institution_id_day_idx" ON "sms_usage_daily"("institution_id", "day");
CREATE INDEX "sms_usage_daily_system_id_day_idx" ON "sms_usage_daily"("system_id", "day");
CREATE INDEX "sms_usage_daily_sms_sender_id_day_idx" ON "sms_usage_daily"("sms_sender_id", "day");

ALTER TABLE "sms_usage_daily" ADD CONSTRAINT "sms_usage_daily_system_id_fkey" FOREIGN KEY ("system_id") REFERENCES "systems"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "sms_usage_daily" ADD CONSTRAINT "sms_usage_daily_institution_id_fkey" FOREIGN KEY ("institution_id") REFERENCES "institutions"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "sms_usage_daily" ADD CONSTRAINT "sms_usage_daily_sms_sender_id_fkey" FOREIGN KEY ("sms_sender_id") REFERENCES "sms_senders"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- Hand-written: what Prisma cannot express.
ALTER TABLE "sms_usage_daily"
  ADD CONSTRAINT "sms_usage_daily_counters_not_negative" CHECK ("messages" >= 0 AND "parts" >= 0),
  ADD CONSTRAINT "sms_usage_daily_parts_cover_messages" CHECK ("parts" >= "messages");

-- An SMS delivery always has its sender (chosen when the notification is accepted), so it
-- can be counted. NOT VALID: checked for new and updated rows, not rows already stored.
ALTER TABLE "deliveries"
  ADD CONSTRAINT "deliveries_sms_has_sender" CHECK ("channel" <> 'sms' OR "sms_sender_id" IS NOT NULL) NOT VALID;

-- The workers count; nothing else changes a counter.
REVOKE ALL ON "sms_usage_daily" FROM avisa_app;
GRANT SELECT, INSERT, UPDATE ON "sms_usage_daily" TO avisa_app;
