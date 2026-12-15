-- T6.3: the /me API. The unread count is grouped by system (bySystem), so the index the
-- count reads carries system_id too: the count stays an index-only scan, cheap enough
-- for every open page to poll it every 30 seconds.
DROP INDEX "inbox_items_user_id_read_at_deleted_at_idx";

CREATE INDEX "inbox_items_user_id_read_at_deleted_at_system_id_idx" ON "inbox_items"("user_id", "read_at", "deleted_at", "system_id");
