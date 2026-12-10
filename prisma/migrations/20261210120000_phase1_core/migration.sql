-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "system_status" AS ENUM ('active', 'suspended', 'retired');

-- CreateEnum
CREATE TYPE "channel" AS ENUM ('sms', 'email', 'inapp', 'push');

-- CreateEnum
CREATE TYPE "delivery_status" AS ENUM ('queued', 'sent', 'delivered', 'failed');

-- CreateEnum
CREATE TYPE "webhook_status" AS ENUM ('pending', 'succeeded', 'failed');

-- CreateTable
CREATE TABLE "institutions" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "acronym" TEXT,
    "status" TEXT NOT NULL,
    "synced_at" TIMESTAMPTZ(6) NOT NULL,
    "default_email_sender_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "institutions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "systems" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "name" TEXT NOT NULL,
    "display_name" TEXT NOT NULL,
    "institution_id" TEXT NOT NULL,
    "wso2_application_id" TEXT NOT NULL,
    "wso2_client_id" TEXT,
    "status" "system_status" NOT NULL DEFAULT 'active',
    "webhook_url" TEXT,
    "webhook_secret_ref" TEXT,
    "default_sms_sender_id" UUID,
    "email_sender_override_id" UUID,
    "sms_daily_limit" INTEGER,
    "email_daily_limit" INTEGER,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "systems_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sms_senders" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "name" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sms_senders_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "system_sms_senders" (
    "system_id" UUID NOT NULL,
    "sms_sender_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "system_sms_senders_pkey" PRIMARY KEY ("system_id","sms_sender_id")
);

-- CreateTable
CREATE TABLE "email_senders" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "address" TEXT NOT NULL,
    "display_name" TEXT,
    "credential_ref" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "email_senders_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "templates" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "system_id" UUID NOT NULL,
    "key" TEXT NOT NULL,
    "description" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "templates_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "template_versions" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "template_id" UUID NOT NULL,
    "system_id" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "variables" JSONB NOT NULL DEFAULT '[]',
    "sms_text" TEXT,
    "email_subject" TEXT,
    "email_text" TEXT,
    "email_html" TEXT,
    "inapp_title" TEXT,
    "inapp_body" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "template_versions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "notifications" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "system_id" UUID NOT NULL,
    "idempotency_key" TEXT NOT NULL,
    "recipient_phone" TEXT,
    "recipient_email" TEXT,
    "recipient_user_id" TEXT,
    "template_version_id" UUID,
    "callback_url" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "notifications_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "notification_contents" (
    "notification_id" UUID NOT NULL,
    "variables" JSONB,
    "sms_text" TEXT,
    "email_subject" TEXT,
    "email_text" TEXT,
    "email_html" TEXT,
    "inapp_title" TEXT,
    "inapp_body" TEXT,
    "purge_after" TIMESTAMPTZ(6) NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "notification_contents_pkey" PRIMARY KEY ("notification_id")
);

-- CreateTable
CREATE TABLE "deliveries" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "notification_id" UUID NOT NULL,
    "channel" "channel" NOT NULL,
    "status" "delivery_status" NOT NULL DEFAULT 'queued',
    "sms_sender_id" UUID,
    "email_sender_id" UUID,
    "provider_reference" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMPTZ(6),
    "last_error" TEXT,
    "sms_parts" SMALLINT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sent_at" TIMESTAMPTZ(6),
    "delivered_at" TIMESTAMPTZ(6),
    "failed_at" TIMESTAMPTZ(6),
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "deliveries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "delivery_events" (
    "id" BIGSERIAL NOT NULL,
    "delivery_id" UUID NOT NULL,
    "from_status" "delivery_status",
    "to_status" "delivery_status" NOT NULL,
    "provider_status" TEXT,
    "detail" TEXT,
    "occurred_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "recorded_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "delivery_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "webhook_dispatches" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "delivery_event_id" BIGINT NOT NULL,
    "url" TEXT NOT NULL,
    "status" "webhook_status" NOT NULL DEFAULT 'pending',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "last_response_status" SMALLINT,
    "last_error" TEXT,
    "last_attempt_at" TIMESTAMPTZ(6),
    "next_attempt_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "webhook_dispatches_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "usage_daily" (
    "day" DATE NOT NULL,
    "system_id" UUID NOT NULL,
    "institution_id" TEXT NOT NULL,
    "sms_messages" INTEGER NOT NULL DEFAULT 0,
    "sms_parts" INTEGER NOT NULL DEFAULT 0,
    "emails" INTEGER NOT NULL DEFAULT 0,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "usage_daily_pkey" PRIMARY KEY ("day","system_id","institution_id")
);

-- CreateIndex
CREATE INDEX "institutions_default_email_sender_id_idx" ON "institutions"("default_email_sender_id");

-- CreateIndex
CREATE UNIQUE INDEX "systems_name_key" ON "systems"("name");

-- CreateIndex
CREATE UNIQUE INDEX "systems_wso2_application_id_key" ON "systems"("wso2_application_id");

-- CreateIndex
CREATE UNIQUE INDEX "systems_wso2_client_id_key" ON "systems"("wso2_client_id");

-- CreateIndex
CREATE INDEX "systems_institution_id_idx" ON "systems"("institution_id");

-- CreateIndex
CREATE INDEX "systems_email_sender_override_id_idx" ON "systems"("email_sender_override_id");

-- CreateIndex
CREATE UNIQUE INDEX "sms_senders_name_key" ON "sms_senders"("name");

-- CreateIndex
CREATE INDEX "system_sms_senders_sms_sender_id_idx" ON "system_sms_senders"("sms_sender_id");

-- CreateIndex
CREATE UNIQUE INDEX "email_senders_address_key" ON "email_senders"("address");

-- CreateIndex
CREATE UNIQUE INDEX "templates_system_id_key_key" ON "templates"("system_id", "key");

-- CreateIndex
CREATE UNIQUE INDEX "templates_id_system_id_key" ON "templates"("id", "system_id");

-- CreateIndex
CREATE UNIQUE INDEX "template_versions_template_id_version_key" ON "template_versions"("template_id", "version");

-- CreateIndex
CREATE UNIQUE INDEX "template_versions_id_system_id_key" ON "template_versions"("id", "system_id");

-- CreateIndex
CREATE INDEX "notifications_system_id_created_at_idx" ON "notifications"("system_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "notifications_template_version_id_system_id_idx" ON "notifications"("template_version_id", "system_id");

-- CreateIndex
CREATE UNIQUE INDEX "notifications_system_id_idempotency_key_key" ON "notifications"("system_id", "idempotency_key");

-- CreateIndex
CREATE INDEX "notification_contents_purge_after_idx" ON "notification_contents"("purge_after");

-- CreateIndex
CREATE INDEX "deliveries_status_next_attempt_at_idx" ON "deliveries"("status", "next_attempt_at");

-- CreateIndex
CREATE INDEX "deliveries_channel_provider_reference_idx" ON "deliveries"("channel", "provider_reference");

-- CreateIndex
CREATE INDEX "deliveries_sms_sender_id_idx" ON "deliveries"("sms_sender_id");

-- CreateIndex
CREATE INDEX "deliveries_email_sender_id_idx" ON "deliveries"("email_sender_id");

-- CreateIndex
CREATE UNIQUE INDEX "deliveries_notification_id_channel_key" ON "deliveries"("notification_id", "channel");

-- CreateIndex
CREATE INDEX "delivery_events_delivery_id_id_idx" ON "delivery_events"("delivery_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "webhook_dispatches_delivery_event_id_key" ON "webhook_dispatches"("delivery_event_id");

-- CreateIndex
CREATE INDEX "webhook_dispatches_status_next_attempt_at_idx" ON "webhook_dispatches"("status", "next_attempt_at");

-- CreateIndex
CREATE INDEX "usage_daily_institution_id_day_idx" ON "usage_daily"("institution_id", "day");

-- CreateIndex
CREATE INDEX "usage_daily_system_id_day_idx" ON "usage_daily"("system_id", "day");

-- AddForeignKey
ALTER TABLE "institutions" ADD CONSTRAINT "institutions_default_email_sender_id_fkey" FOREIGN KEY ("default_email_sender_id") REFERENCES "email_senders"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "systems" ADD CONSTRAINT "systems_institution_id_fkey" FOREIGN KEY ("institution_id") REFERENCES "institutions"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "systems" ADD CONSTRAINT "systems_id_default_sms_sender_id_fkey" FOREIGN KEY ("id", "default_sms_sender_id") REFERENCES "system_sms_senders"("system_id", "sms_sender_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "systems" ADD CONSTRAINT "systems_email_sender_override_id_fkey" FOREIGN KEY ("email_sender_override_id") REFERENCES "email_senders"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "system_sms_senders" ADD CONSTRAINT "system_sms_senders_system_id_fkey" FOREIGN KEY ("system_id") REFERENCES "systems"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "system_sms_senders" ADD CONSTRAINT "system_sms_senders_sms_sender_id_fkey" FOREIGN KEY ("sms_sender_id") REFERENCES "sms_senders"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "templates" ADD CONSTRAINT "templates_system_id_fkey" FOREIGN KEY ("system_id") REFERENCES "systems"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "template_versions" ADD CONSTRAINT "template_versions_template_id_system_id_fkey" FOREIGN KEY ("template_id", "system_id") REFERENCES "templates"("id", "system_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_system_id_fkey" FOREIGN KEY ("system_id") REFERENCES "systems"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_template_version_id_system_id_fkey" FOREIGN KEY ("template_version_id", "system_id") REFERENCES "template_versions"("id", "system_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "notification_contents" ADD CONSTRAINT "notification_contents_notification_id_fkey" FOREIGN KEY ("notification_id") REFERENCES "notifications"("id") ON DELETE CASCADE ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "deliveries" ADD CONSTRAINT "deliveries_notification_id_fkey" FOREIGN KEY ("notification_id") REFERENCES "notifications"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "deliveries" ADD CONSTRAINT "deliveries_sms_sender_id_fkey" FOREIGN KEY ("sms_sender_id") REFERENCES "sms_senders"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "deliveries" ADD CONSTRAINT "deliveries_email_sender_id_fkey" FOREIGN KEY ("email_sender_id") REFERENCES "email_senders"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "delivery_events" ADD CONSTRAINT "delivery_events_delivery_id_fkey" FOREIGN KEY ("delivery_id") REFERENCES "deliveries"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "webhook_dispatches" ADD CONSTRAINT "webhook_dispatches_delivery_event_id_fkey" FOREIGN KEY ("delivery_event_id") REFERENCES "delivery_events"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "usage_daily" ADD CONSTRAINT "usage_daily_system_id_fkey" FOREIGN KEY ("system_id") REFERENCES "systems"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "usage_daily" ADD CONSTRAINT "usage_daily_institution_id_fkey" FOREIGN KEY ("institution_id") REFERENCES "institutions"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- ---------------------------------------------------------------------------------
-- Hand-written below: what Prisma cannot express. prisma migrate diff ignores CHECK
-- constraints and privileges, so these never show up as drift. Keep them in step
-- with the comments in prisma/schema.prisma and with docs/data-model.md.
-- ---------------------------------------------------------------------------------

-- systems
ALTER TABLE "systems"
  ADD CONSTRAINT "systems_name_format" CHECK ("name" ~ '^[a-z0-9][a-z0-9-]{1,62}$'),
  ADD CONSTRAINT "systems_webhook_secret_required" CHECK ("webhook_url" IS NULL OR "webhook_secret_ref" IS NOT NULL),
  ADD CONSTRAINT "systems_limits_not_negative" CHECK ("sms_daily_limit" >= 0 AND "email_daily_limit" >= 0);

-- email_senders
ALTER TABLE "email_senders"
  ADD CONSTRAINT "email_senders_address_format" CHECK ("address" = lower("address") AND "address" LIKE '%_@_%');

-- template_versions: every channel's content is complete, and there is at least one.
ALTER TABLE "template_versions"
  ADD CONSTRAINT "template_versions_version_positive" CHECK ("version" >= 1),
  ADD CONSTRAINT "template_versions_variables_array" CHECK (jsonb_typeof("variables") = 'array'),
  ADD CONSTRAINT "template_versions_email_complete" CHECK (("email_subject" IS NULL) = ("email_text" IS NULL AND "email_html" IS NULL)),
  ADD CONSTRAINT "template_versions_inapp_complete" CHECK ("inapp_title" IS NULL OR "inapp_body" IS NOT NULL),
  ADD CONSTRAINT "template_versions_has_channel" CHECK (num_nonnulls("sms_text", "email_subject", "inapp_body") >= 1);

-- notifications
ALTER TABLE "notifications"
  ADD CONSTRAINT "notifications_idempotency_key_length" CHECK (char_length("idempotency_key") BETWEEN 1 AND 255),
  ADD CONSTRAINT "notifications_has_recipient" CHECK (num_nonnulls("recipient_phone", "recipient_email", "recipient_user_id") >= 1),
  ADD CONSTRAINT "notifications_phone_e164" CHECK ("recipient_phone" ~ '^\+[1-9][0-9]{6,14}$'),
  ADD CONSTRAINT "notifications_email_format" CHECK ("recipient_email" = lower("recipient_email") AND "recipient_email" LIKE '%_@_%');

-- notification_contents
ALTER TABLE "notification_contents"
  ADD CONSTRAINT "notification_contents_variables_object" CHECK ("variables" IS NULL OR jsonb_typeof("variables") = 'object'),
  ADD CONSTRAINT "notification_contents_email_complete" CHECK (("email_subject" IS NULL) = ("email_text" IS NULL AND "email_html" IS NULL));

-- deliveries: per-channel columns only on their channel; each status has its timestamp.
ALTER TABLE "deliveries"
  ADD CONSTRAINT "deliveries_attempts_not_negative" CHECK ("attempts" >= 0),
  ADD CONSTRAINT "deliveries_sms_parts_positive" CHECK ("sms_parts" >= 1),
  ADD CONSTRAINT "deliveries_sms_columns" CHECK ("channel" = 'sms' OR ("sms_sender_id" IS NULL AND "sms_parts" IS NULL)),
  ADD CONSTRAINT "deliveries_email_columns" CHECK ("channel" = 'email' OR "email_sender_id" IS NULL),
  ADD CONSTRAINT "deliveries_status_timestamps" CHECK (
    ("status" <> 'sent' OR "sent_at" IS NOT NULL)
    AND ("status" <> 'delivered' OR "delivered_at" IS NOT NULL)
    AND ("status" <> 'failed' OR "failed_at" IS NOT NULL)
  );

-- delivery_events: a change of status; the first event of a delivery is queued.
ALTER TABLE "delivery_events"
  ADD CONSTRAINT "delivery_events_is_change" CHECK ("from_status" IS DISTINCT FROM "to_status"),
  ADD CONSTRAINT "delivery_events_starts_queued" CHECK ("from_status" IS NOT NULL OR "to_status" = 'queued');

-- webhook_dispatches
ALTER TABLE "webhook_dispatches"
  ADD CONSTRAINT "webhook_dispatches_attempts_not_negative" CHECK ("attempts" >= 0),
  ADD CONSTRAINT "webhook_dispatches_response_status" CHECK ("last_response_status" BETWEEN 100 AND 599);

-- usage_daily
ALTER TABLE "usage_daily"
  ADD CONSTRAINT "usage_daily_counters_not_negative" CHECK ("sms_messages" >= 0 AND "sms_parts" >= 0 AND "emails" >= 0),
  ADD CONSTRAINT "usage_daily_parts_cover_messages" CHECK ("sms_parts" >= "sms_messages");

-- Privileges of avisa_app (the API and the workers). The database's default privileges
-- (infra/postgres/sql/database-setup.sql) give it SELECT, INSERT, UPDATE and DELETE on
-- every new table; here each table gets only what the application needs. This also
-- takes away its access to _prisma_migrations.
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM avisa_app;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM avisa_app;

-- Configuration, written by the admin API and the institution sync. Never deleted:
-- a system or sender is retired or deactivated instead.
GRANT SELECT, INSERT, UPDATE ON "institutions", "systems", "sms_senders", "email_senders", "templates" TO avisa_app;
-- Assignments can be removed.
GRANT SELECT, INSERT, DELETE ON "system_sms_senders" TO avisa_app;
-- Immutable once written: template versions, notifications and the delivery history.
GRANT SELECT, INSERT ON "template_versions", "notifications", "delivery_events" TO avisa_app;
GRANT USAGE ON SEQUENCE "delivery_events_id_seq" TO avisa_app;
-- Content is written once and deleted by the retention purge (T4.3).
GRANT SELECT, INSERT, DELETE ON "notification_contents" TO avisa_app;
-- State that the workers move forward.
GRANT SELECT, INSERT, UPDATE ON "deliveries", "webhook_dispatches", "usage_daily" TO avisa_app;
