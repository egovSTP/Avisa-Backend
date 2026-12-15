-- T3.3: the common e-mail layout, the ready-to-use templates, bounces and suppression.
--
-- systems.email_logo_url: the system's logo in the e-mail layout (https only).
--
-- Base templates: a template without a system (templates.system_id IS NULL), with
-- versions without a system either. Read-only for avisa_app (row-level security below):
-- only migrations create or change them. They cannot be sent: notifications reference
-- template_versions by (id, system_id), and no system's id matches NULL. A copy into a
-- system (copyBaseTemplate(), T4.1) is an ordinary template with based_on_template_id.
--
-- template_versions.published_at: NULL is a draft (a copy starts as one), not used for
-- notifications. Set once, when the version is published; avisa_app may change that
-- column only, and only from NULL.
--
-- email_bounces: every DSN (RFC 3464) the bounce job matched to a delivery. Holds the
-- recipient's address (personal data) to count hard bounces per address.
-- email_suppressions: addresses Avisa no longer sends to, one row per address; removing
-- one (T4.1) sets removed_at, and a later hard bounce suppresses it again.

-- CreateEnum
CREATE TYPE "bounce_action" AS ENUM ('failed', 'delayed', 'delivered', 'relayed', 'expanded');

-- CreateEnum
CREATE TYPE "suppression_reason" AS ENUM ('invalid_address', 'repeated_hard_bounces');

-- AlterTable
ALTER TABLE "systems" ADD COLUMN     "email_logo_url" TEXT;

-- AlterTable
ALTER TABLE "templates" ADD COLUMN     "based_on_template_id" UUID,
ALTER COLUMN "system_id" DROP NOT NULL;

-- AlterTable
ALTER TABLE "template_versions" ADD COLUMN     "published_at" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,
ALTER COLUMN "system_id" DROP NOT NULL;

-- CreateTable
CREATE TABLE "email_bounces" (
    "id" BIGSERIAL NOT NULL,
    "delivery_id" UUID NOT NULL,
    "address" TEXT NOT NULL,
    "action" "bounce_action" NOT NULL,
    "status" TEXT NOT NULL,
    "diagnostic" TEXT,
    "reporting_mta" TEXT,
    "source_key" TEXT NOT NULL,
    "arrived_at" TIMESTAMPTZ(6) NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "email_bounces_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "email_suppressions" (
    "address" TEXT NOT NULL,
    "reason" "suppression_reason" NOT NULL,
    "status" TEXT NOT NULL,
    "bounce_id" BIGINT,
    "suppressed_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "removed_at" TIMESTAMPTZ(6),
    "removed_by" TEXT,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "email_suppressions_pkey" PRIMARY KEY ("address")
);

-- CreateIndex
CREATE INDEX "email_bounces_delivery_id_idx" ON "email_bounces"("delivery_id");

-- CreateIndex
CREATE INDEX "email_bounces_address_created_at_idx" ON "email_bounces"("address", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "email_bounces_source_key_delivery_id_key" ON "email_bounces"("source_key", "delivery_id");

-- CreateIndex
CREATE INDEX "email_suppressions_bounce_id_idx" ON "email_suppressions"("bounce_id");

-- CreateIndex
CREATE INDEX "templates_based_on_template_id_idx" ON "templates"("based_on_template_id");

-- AddForeignKey
ALTER TABLE "templates" ADD CONSTRAINT "templates_based_on_template_id_fkey" FOREIGN KEY ("based_on_template_id") REFERENCES "templates"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "template_versions" ADD CONSTRAINT "template_versions_template_id_fkey" FOREIGN KEY ("template_id") REFERENCES "templates"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "email_bounces" ADD CONSTRAINT "email_bounces_delivery_id_fkey" FOREIGN KEY ("delivery_id") REFERENCES "deliveries"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "email_suppressions" ADD CONSTRAINT "email_suppressions_bounce_id_fkey" FOREIGN KEY ("bounce_id") REFERENCES "email_bounces"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- Hand-written below: what Prisma cannot express.

-- Versions published before drafts existed were published when they were written.
UPDATE "template_versions" SET "published_at" = "created_at";

ALTER TABLE "systems"
  ADD CONSTRAINT "systems_email_logo_url_https"
    CHECK ("email_logo_url" IS NULL OR ("email_logo_url" ~ '^https://[^\s/?#@]+(/[^\s]*)?$' AND length("email_logo_url") <= 2048));

-- One base template per key: NULL system ids count as equal here.
DROP INDEX "templates_system_id_key_key";
CREATE UNIQUE INDEX "templates_system_id_key_key" ON "templates"("system_id", "key") NULLS NOT DISTINCT;

ALTER TABLE "templates"
  ADD CONSTRAINT "templates_base_is_original"
    CHECK ("system_id" IS NOT NULL OR "based_on_template_id" IS NULL);

-- A copy is based on a base template, and a template never changes owner.
CREATE FUNCTION "templates_check_owner"() RETURNS trigger
LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW."system_id" IS DISTINCT FROM OLD."system_id" THEN
    RAISE EXCEPTION 'template %: its system cannot change', OLD."id" USING ERRCODE = '23514';
  END IF;
  IF NEW."based_on_template_id" IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM "templates" b WHERE b."id" = NEW."based_on_template_id" AND b."system_id" IS NULL
  ) THEN
    RAISE EXCEPTION 'template %: based_on_template_id must be a base template', NEW."id"
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "templates_check_owner" BEFORE INSERT OR UPDATE ON "templates"
  FOR EACH ROW EXECUTE FUNCTION "templates_check_owner"();

-- A version has its template's system (NULL for a base template). The composite foreign
-- key checks this only when system_id is not NULL; this covers the NULL case too.
-- Published once: published_at goes from NULL to a time, and never changes after.
CREATE FUNCTION "template_versions_check"() RETURNS trigger
LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM "templates" t
     WHERE t."id" = NEW."template_id" AND t."system_id" IS NOT DISTINCT FROM NEW."system_id"
  ) THEN
    RAISE EXCEPTION 'template version %: system_id must be its template''s', NEW."id"
      USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'UPDATE' AND OLD."published_at" IS NOT NULL
     AND NEW."published_at" IS DISTINCT FROM OLD."published_at" THEN
    RAISE EXCEPTION 'template version %: already published', OLD."id" USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "template_versions_check" BEFORE INSERT OR UPDATE ON "template_versions"
  FOR EACH ROW EXECUTE FUNCTION "template_versions_check"();

-- Base templates are read-only for avisa_app: it reads every template, and writes only
-- those of a system. The owner (avisa_migrator, migrations) is not subject to this.
ALTER TABLE "templates" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "templates_read" ON "templates" FOR SELECT TO avisa_app USING (true);
CREATE POLICY "templates_insert_own" ON "templates" FOR INSERT TO avisa_app
  WITH CHECK ("system_id" IS NOT NULL);
CREATE POLICY "templates_update_own" ON "templates" FOR UPDATE TO avisa_app
  USING ("system_id" IS NOT NULL) WITH CHECK ("system_id" IS NOT NULL);

ALTER TABLE "template_versions" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "template_versions_read" ON "template_versions" FOR SELECT TO avisa_app USING (true);
CREATE POLICY "template_versions_insert_own" ON "template_versions" FOR INSERT TO avisa_app
  WITH CHECK ("system_id" IS NOT NULL);
CREATE POLICY "template_versions_update_own" ON "template_versions" FOR UPDATE TO avisa_app
  USING ("system_id" IS NOT NULL) WITH CHECK ("system_id" IS NOT NULL);

-- Publishing a draft is the one change to a version.
GRANT UPDATE ("published_at") ON "template_versions" TO avisa_app;

ALTER TABLE "email_bounces"
  ADD CONSTRAINT "email_bounces_address_lower" CHECK ("address" = lower("address") AND "address" LIKE '%@%'),
  ADD CONSTRAINT "email_bounces_status_format" CHECK ("status" ~ '^[245]\.[0-9]{1,3}\.[0-9]{1,3}$'),
  ADD CONSTRAINT "email_bounces_diagnostic_short" CHECK (length("diagnostic") <= 500),
  ADD CONSTRAINT "email_bounces_reporting_mta_short" CHECK (length("reporting_mta") <= 255),
  ADD CONSTRAINT "email_bounces_source_key_format" CHECK ("source_key" ~ '^[0-9a-f]{64}$');

ALTER TABLE "email_suppressions"
  ADD CONSTRAINT "email_suppressions_address_lower" CHECK ("address" = lower("address") AND "address" LIKE '%@%'),
  ADD CONSTRAINT "email_suppressions_status_format" CHECK ("status" ~ '^5\.[0-9]{1,3}\.[0-9]{1,3}$'),
  ADD CONSTRAINT "email_suppressions_removal" CHECK (("removed_at" IS NULL) = ("removed_by" IS NULL));

-- History: bounces are only added. Suppressions are added, removed and added again.
REVOKE ALL ON "email_bounces", "email_suppressions" FROM avisa_app;
GRANT SELECT, INSERT ON "email_bounces" TO avisa_app;
GRANT SELECT, INSERT, UPDATE ON "email_suppressions" TO avisa_app;

-- Base e-mail templates, version 1: generated by npm run templates:base-sql
-- from src/modules/templates/base-templates.ts. Do not edit by hand.

INSERT INTO "templates" ("system_id", "key", "description")
VALUES (NULL, $avisa$aviso-simples$avisa$, $avisa$Aviso simples: informa, sem pedir nenhuma ação.$avisa$)
ON CONFLICT ("system_id", "key") DO NOTHING;

INSERT INTO "template_versions" ("template_id", "system_id", "version", "variables", "sms_text",
  "email_subject", "email_text", "email_html", "inapp_title", "inapp_body", "inapp_link")
SELECT "id", NULL, 1, $avisa$[{"name":"titulo","type":"string","description":"Título: o assunto do email e o cabeçalho da mensagem.","example":"Alteração do horário de atendimento"},{"name":"mensagem","type":"string","description":"O texto da mensagem. As quebras de linha mantêm-se.","example":"A partir de 5 de janeiro, o balcão de atendimento passa a abrir às 8h00 e a fechar às 15h00, de segunda a sexta-feira.\nOs serviços online continuam disponíveis."}]$avisa$::jsonb,
  NULL, $avisa${{titulo}}$avisa$, $avisa${{titulo}}

{{mensagem}}$avisa$,
  $avisa$<h1 style="margin:0 0 16px;font-size:22px;line-height:28px;font-weight:bold;color:#0B2559">{{titulo}}</h1>
<p style="margin:0 0 16px">{{mensagem}}</p>$avisa$, NULL, NULL, NULL
FROM "templates" WHERE "system_id" IS NULL AND "key" = $avisa$aviso-simples$avisa$
ON CONFLICT ("template_id", "version") DO NOTHING;

INSERT INTO "templates" ("system_id", "key", "description")
VALUES (NULL, $avisa$pedido-de-acao$avisa$, $avisa$Pedido de ação: pede ao destinatário que faça algo até uma data (pagar, renovar, enviar um documento em falta).$avisa$)
ON CONFLICT ("system_id", "key") DO NOTHING;

INSERT INTO "template_versions" ("template_id", "system_id", "version", "variables", "sms_text",
  "email_subject", "email_text", "email_html", "inapp_title", "inapp_body", "inapp_link")
SELECT "id", NULL, 1, $avisa$[{"name":"titulo","type":"string","description":"Título: o assunto do email e o cabeçalho da mensagem.","example":"Pagamento do imposto pessoal anual"},{"name":"mensagem","type":"string","description":"O texto da mensagem. As quebras de linha mantêm-se.","example":"O imposto pessoal anual de 2026, no valor de 1 500,00 STN, ainda não foi pago. Pode pagar no GovPay ou num balcão das Finanças."},{"name":"prazo","type":"date","description":"Data limite para a ação.","example":"2026-12-31"},{"name":"acao","type":"link","description":"O botão: o texto e o endereço https para onde leva.","example":{"text":"Pagar agora","url":"https://govpay.gov.st/pagar/GP-2026-0042"}}]$avisa$::jsonb,
  NULL, $avisa${{titulo}}$avisa$, $avisa${{titulo}}

{{mensagem}}

Prazo: {{prazo}}

{{acao}}$avisa$,
  $avisa$<h1 style="margin:0 0 16px;font-size:22px;line-height:28px;font-weight:bold;color:#0B2559">{{titulo}}</h1>
<p style="margin:0 0 16px">{{mensagem}}</p>
<p style="margin:0 0 16px">Prazo: <strong>{{prazo}}</strong></p>
{{acao}}$avisa$, NULL, NULL, NULL
FROM "templates" WHERE "system_id" IS NULL AND "key" = $avisa$pedido-de-acao$avisa$
ON CONFLICT ("template_id", "version") DO NOTHING;

INSERT INTO "templates" ("system_id", "key", "description")
VALUES (NULL, $avisa$comprovativo$avisa$, $avisa$Comprovativo: confirma o que foi feito, com os detalhes (recibos, confirmação de pedidos, marcações).$avisa$)
ON CONFLICT ("system_id", "key") DO NOTHING;

INSERT INTO "template_versions" ("template_id", "system_id", "version", "variables", "sms_text",
  "email_subject", "email_text", "email_html", "inapp_title", "inapp_body", "inapp_link")
SELECT "id", NULL, 1, $avisa$[{"name":"titulo","type":"string","description":"Título: o assunto do email e o cabeçalho da mensagem.","example":"Recibo de pagamento"},{"name":"mensagem","type":"string","description":"O texto da mensagem. As quebras de linha mantêm-se.","example":"Confirmamos a receção do seu pagamento. Guarde este email como comprovativo."},{"name":"detalhes","type":"list","description":"Os detalhes, em linhas de rótulo e valor.","example":[{"label":"Referência","value":"GP-2026-0042"},{"label":"Valor","value":"1 500,00 STN"},{"label":"Data","value":"14/12/2026"}]},{"name":"ligacao","type":"link","required":false,"description":"Opcional: um botão para ver o pedido ou descarregar o documento.","example":{"text":"Ver recibo","url":"https://govpay.gov.st/recibos/GP-2026-0042"}}]$avisa$::jsonb,
  NULL, $avisa${{titulo}}$avisa$, $avisa${{titulo}}

{{mensagem}}

{{detalhes}}

{{ligacao}}$avisa$,
  $avisa$<h1 style="margin:0 0 16px;font-size:22px;line-height:28px;font-weight:bold;color:#0B2559">{{titulo}}</h1>
<p style="margin:0 0 16px">{{mensagem}}</p>
{{detalhes}}
{{ligacao}}$avisa$, NULL, NULL, NULL
FROM "templates" WHERE "system_id" IS NULL AND "key" = $avisa$comprovativo$avisa$
ON CONFLICT ("template_id", "version") DO NOTHING;
