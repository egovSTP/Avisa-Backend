-- Systems authenticate on the exposed API with keys issued by Avisa (ADR 0004).
-- The WSO2 application id stays on systems for reference only, so it becomes optional.

-- AlterTable
ALTER TABLE "systems" ALTER COLUMN "wso2_application_id" DROP NOT NULL;

-- CreateTable
CREATE TABLE "system_api_keys" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "system_id" UUID NOT NULL,
    "prefix" TEXT NOT NULL,
    "key_hash" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(6),
    "last_used_at" TIMESTAMPTZ(6),
    "revoked_at" TIMESTAMPTZ(6),

    CONSTRAINT "system_api_keys_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "system_api_keys_prefix_key" ON "system_api_keys"("prefix");

-- CreateIndex
CREATE UNIQUE INDEX "system_api_keys_key_hash_key" ON "system_api_keys"("key_hash");

-- CreateIndex
CREATE INDEX "system_api_keys_system_id_idx" ON "system_api_keys"("system_id");

-- AddForeignKey
ALTER TABLE "system_api_keys" ADD CONSTRAINT "system_api_keys_system_id_fkey" FOREIGN KEY ("system_id") REFERENCES "systems"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- ---------------------------------------------------------------------------------
-- Hand-written below: what Prisma cannot express. prisma migrate diff ignores CHECK
-- constraints and privileges, so these never show up as drift. Keep them in step
-- with the comments in prisma/schema.prisma and with docs/data-model.md.
-- ---------------------------------------------------------------------------------

-- system_api_keys: a hash, never the key; the prefix is the key's public start.
ALTER TABLE "system_api_keys"
  ADD CONSTRAINT "system_api_keys_hash_format" CHECK ("key_hash" ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT "system_api_keys_prefix_format" CHECK ("prefix" ~ '^avisa_[A-Za-z0-9_-]{8}$'),
  ADD CONSTRAINT "system_api_keys_label_length" CHECK (char_length("label") BETWEEN 1 AND 100),
  ADD CONSTRAINT "system_api_keys_expires_after_creation" CHECK ("expires_at" IS NULL OR "expires_at" > "created_at"),
  ADD CONSTRAINT "system_api_keys_revoked_after_creation" CHECK ("revoked_at" IS NULL OR "revoked_at" >= "created_at");

-- Privileges of avisa_app: keys are issued (INSERT), checked (SELECT), and marked used or
-- revoked (UPDATE). Never deleted, so the history of who could call stays.
REVOKE ALL ON "system_api_keys" FROM avisa_app;
GRANT SELECT, INSERT, UPDATE ON "system_api_keys" TO avisa_app;
