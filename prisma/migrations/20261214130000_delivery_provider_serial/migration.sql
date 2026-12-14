-- T2.1: what the SMS handler needs to send through Unitel without sending twice.
--
-- provider_serial: a number Avisa gives the provider for this delivery (Unitel's
-- SerialNo). Unique, assigned when the delivery is stored, and the same on every attempt,
-- so a retry carries the same reference as the first attempt (CLAUDE.md, rule 4).
--
-- ambiguous_attempts: attempts whose outcome was unknown (e.g. a timeout after the request
-- was sent): the provider may have taken the message. The handler uses it to resend at
-- most once when the provider has no status query.

ALTER TABLE "deliveries" ADD COLUMN "provider_serial" BIGSERIAL NOT NULL;
ALTER TABLE "deliveries" ADD COLUMN "ambiguous_attempts" SMALLINT NOT NULL DEFAULT 0;

CREATE UNIQUE INDEX "deliveries_provider_serial_key" ON "deliveries"("provider_serial");
