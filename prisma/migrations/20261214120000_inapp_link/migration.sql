-- T1.5: in-app notifications may carry a link (title, body, optional link).
-- In a template version it may hold {{variables}} after a fixed https:// origin; in a
-- notification's content it is the rendered link. Purged with the rest of the content.

ALTER TABLE "template_versions" ADD COLUMN "inapp_link" TEXT;
ALTER TABLE "notification_contents" ADD COLUMN "inapp_link" TEXT;

ALTER TABLE "template_versions"
  ADD CONSTRAINT "template_versions_inapp_link" CHECK (
    "inapp_link" IS NULL OR ("inapp_body" IS NOT NULL AND "inapp_link" ~ '^https://[^/?#{}]+([/?#]|$)')
  );

ALTER TABLE "notification_contents"
  ADD CONSTRAINT "notification_contents_inapp_link" CHECK (
    "inapp_link" IS NULL OR ("inapp_body" IS NOT NULL AND "inapp_link" ~ '^https://[^/?#]+([/?#]|$)')
  );
