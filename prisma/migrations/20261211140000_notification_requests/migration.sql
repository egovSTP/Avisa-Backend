-- POST /notifications (T1.3): what a request needs beyond the recipient and content.
--   request_hash  tells an idempotent retry (same hash: the original is returned)
--                 from a reused key (another hash: 409). No notification exists yet,
--                 so the column can be NOT NULL without a default.
--   reference     the caller's own id, echoed back in every answer.

-- AlterTable
ALTER TABLE "notifications" ADD COLUMN     "reference" TEXT,
ADD COLUMN     "request_hash" TEXT NOT NULL;

-- Hand-written below: what Prisma cannot express. prisma migrate diff ignores CHECK
-- constraints; keep them in step with the comments in prisma/schema.prisma.

ALTER TABLE "notifications"
  ADD CONSTRAINT "notifications_request_hash_format" CHECK ("request_hash" ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT "notifications_reference_length" CHECK (char_length("reference") BETWEEN 1 AND 128);
