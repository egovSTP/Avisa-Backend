-- T3.1: an optional Reply-To for a system's e-mails (e.g. apoio@govpay.gov.st), so that
-- answers reach a mailbox someone reads instead of the no-reply sender.

ALTER TABLE "systems" ADD COLUMN "email_reply_to" TEXT;

-- Hand-written: what Prisma cannot express. Lower case, like every address Avisa stores.
ALTER TABLE "systems"
  ADD CONSTRAINT "systems_email_reply_to_format" CHECK ("email_reply_to" = lower("email_reply_to") AND "email_reply_to" LIKE '%_@_%');
