-- Início's activity over a period (GET /admin/activity) for every institution reads
-- notifications by created_at alone; (system_id, created_at) only serves one system.
CREATE INDEX "notifications_created_at_idx" ON "notifications"("created_at");
