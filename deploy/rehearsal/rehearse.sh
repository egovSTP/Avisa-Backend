#!/bin/sh
# The failover rehearsal on one machine (T4.4). docs/runbook.md#failover-test.
#
#   ./rehearse.sh build      build both images from this checkout
#   ./rehearse.sh up         start everything (PostgreSQL, migration, 2 API, 2 workers, LB)
#   ./rehearse.sh failover   seed a test system and run scripts/failover-test.ts, killing
#                            api-1 and worker-2 during the burst
#   ./rehearse.sh down       stop and delete everything, data included
set -eu
here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../.." && pwd)"
dc() { docker compose --project-directory "$here" --env-file "$here/compose.env" -f "$here/compose.yml" "$@"; }

case "${1:-}" in
  build)
    docker build -t avisa-backend:rehearsal "$root"
    docker build --target migrator -t avisa-backend-migrator:rehearsal "$root"
    ;;
  up)
    dc up -d --wait
    ;;
  failover)
    shift
    psql() { dc exec -T postgres psql -q -U postgres -d avisa "$@"; }
    psql -c "INSERT INTO institutions (id, name, status, synced_at)
             VALUES ('inst-rehearsal', 'Ensaio', 'active', now()) ON CONFLICT DO NOTHING;" >/dev/null
    cli() { dc exec -T api-1 node "dist/cli/$@"; }
    if ! cli admin.js system show failover >/dev/null 2>&1; then
      cli admin.js system create failover --display-name "Teste de failover" --institution inst-rehearsal >/dev/null
      cli admin.js sms-sender add GOV.ST >/dev/null
      cli admin.js sms-sender assign GOV.ST failover --default >/dev/null
    fi
    key="$(cli api-keys.js issue failover rehearsal-$(date +%s) | grep -E '^avisa_[A-Za-z0-9_-]+$' | head -n 1)"
    [ -n "$key" ] || { echo "could not issue an API key" >&2; exit 1; }
    curl -fsS -X POST http://127.0.0.1:4011/admin/reset >/dev/null
    cd "$root"
    FAILOVER_API_KEY="$key" \
    PDI_GATEWAY_SECRET="$(grep '^PDI_GATEWAY_SECRET=' "$here/rehearsal.env" | cut -d= -f2-)" \
    FAILOVER_SIM_URL=http://127.0.0.1:4011 \
    FAILOVER_DATABASE_URL=postgresql://avisa_backup:rehearsal-backup@127.0.0.1:55433/avisa \
      npx tsx scripts/failover-test.ts --url http://127.0.0.1:8088 \
        --kill-api "docker kill avisa-rehearsal-api-1-1" \
        --kill-worker "docker kill avisa-rehearsal-worker-2-1" \
        "$@"
    ;;
  down)
    dc down --volumes --remove-orphans
    ;;
  *)
    sed -n '2,10p' "$0"
    exit 2
    ;;
esac
