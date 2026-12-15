-- Hourly e-mail rate limit (T3.2).
--
-- email_send_slots     one row per e-mail send attempt that took a slot of a bucket's hourly
--                      allowance; counted over a sliding hour by taken_at, deleted when the
--                      attempt did not reach the provider or the job is retried.
-- email_rate_buckets   one row per bucket, holding the cooldown set when the provider
--                      refuses for rate reasons.
-- templates            gains high_priority: such e-mails use the reserved share of the allowance.

-- AlterTable
ALTER TABLE "templates" ADD COLUMN     "high_priority" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "email_send_slots" (
    "id" BIGSERIAL NOT NULL,
    "bucket" TEXT NOT NULL,
    "taken_at" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
    "delivery_id" UUID NOT NULL,
    "job_id" UUID NOT NULL,

    CONSTRAINT "email_send_slots_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "email_rate_buckets" (
    "bucket" TEXT NOT NULL,
    "cooldown_until" TIMESTAMPTZ(6),

    CONSTRAINT "email_rate_buckets_pkey" PRIMARY KEY ("bucket")
);

-- CreateIndex
CREATE INDEX "email_send_slots_bucket_taken_at_idx" ON "email_send_slots"("bucket", "taken_at");

-- AddForeignKey
ALTER TABLE "email_send_slots" ADD CONSTRAINT "email_send_slots_delivery_id_fkey" FOREIGN KEY ("delivery_id") REFERENCES "deliveries"("id") ON DELETE CASCADE ON UPDATE RESTRICT;

-- ---------------------------------------------------------------------------------
-- Hand-written below: what Prisma cannot express. prisma migrate diff ignores CHECK
-- constraints and privileges, so these never show up as drift. Keep them in step
-- with the comments in prisma/schema.prisma and with docs/data-model.md.
-- ---------------------------------------------------------------------------------

-- Bucket names: a short lower-case slug.
ALTER TABLE "email_send_slots"
  ADD CONSTRAINT "email_send_slots_bucket_format" CHECK ("bucket" ~ '^[a-z][a-z0-9_-]{0,31}$');
ALTER TABLE "email_rate_buckets"
  ADD CONSTRAINT "email_rate_buckets_bucket_format" CHECK ("bucket" ~ '^[a-z][a-z0-9_-]{0,31}$');

-- Privileges of avisa_app. Slots are taken (INSERT), counted (SELECT) and released or
-- pruned (DELETE); buckets are created, read and have their cooldown moved.
REVOKE ALL ON "email_send_slots", "email_rate_buckets" FROM avisa_app;
REVOKE ALL ON SEQUENCE "email_send_slots_id_seq" FROM avisa_app;
GRANT SELECT, INSERT, DELETE ON "email_send_slots" TO avisa_app;
GRANT SELECT, INSERT, UPDATE ON "email_rate_buckets" TO avisa_app;
GRANT USAGE ON SEQUENCE "email_send_slots_id_seq" TO avisa_app;
