-- T3.1: the global default e-mail sender, kept in the database so that the admin API
-- (T4.1) and dashboard (T5.2) can change it without a release. Used when neither the
-- request, the system nor its institution names a sender.
--
-- settings has exactly one row (id = true). Starts with noreply@avisa.gov.st, logging in
-- with the SMTP credential reference (SMTP_USER / SMTP_PASSWORD).

CREATE TABLE "settings" (
    "id" BOOLEAN NOT NULL DEFAULT true,
    "default_email_sender_id" UUID,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "settings_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "settings_default_email_sender_id_idx" ON "settings"("default_email_sender_id");

ALTER TABLE "settings" ADD CONSTRAINT "settings_default_email_sender_id_fkey" FOREIGN KEY ("default_email_sender_id") REFERENCES "email_senders"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- Hand-written: what Prisma cannot express. One row only.
ALTER TABLE "settings" ADD CONSTRAINT "settings_single_row" CHECK ("id");

INSERT INTO "email_senders" ("address", "display_name", "credential_ref")
VALUES ('noreply@avisa.gov.st', 'Avisa', 'SMTP')
ON CONFLICT ("address") DO NOTHING;

INSERT INTO "settings" ("id", "default_email_sender_id")
SELECT true, "id" FROM "email_senders" WHERE "address" = 'noreply@avisa.gov.st';

-- The admin API changes the row; nobody adds or deletes one.
REVOKE ALL ON "settings" FROM avisa_app;
GRANT SELECT, UPDATE ON "settings" TO avisa_app;
