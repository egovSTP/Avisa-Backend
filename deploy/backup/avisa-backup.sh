#!/bin/sh
# Nightly backup of Avisa's database (T4.4): pg_dump in custom format as avisa_backup,
# a SHA-256 beside it, kept BACKUP_KEEP_DAYS days, and optionally copied off the VM.
# Run by avisa-backup.timer (systemd) with /etc/avisa/backup.env; docs/runbook.md.
#
#   BACKUP_DATABASE_URL   postgresql://avisa_backup:...@10.20.0.21:5432/avisa (required)
#   BACKUP_DIR            default /var/backups/avisa
#   BACKUP_KEEP_DAYS      default 14
#   BACKUP_GPG_RECIPIENT  if set, the off-site copy is encrypted to this key
#   BACKUP_OFFSITE        if set, an rsync target (user@host:/path) for the off-site copy
#   PG_IMAGE              default postgres:19 (the client matches the server's major)
#
# Dumps hold personal data until the retention purge has run on them: the directory is
# root-only, and an off-site copy should be encrypted (docs/data-protection.md).
set -eu

: "${BACKUP_DATABASE_URL:?set BACKUP_DATABASE_URL (see /etc/avisa/backup.env)}"
BACKUP_DIR="${BACKUP_DIR:-/var/backups/avisa}"
BACKUP_KEEP_DAYS="${BACKUP_KEEP_DAYS:-14}"
PG_IMAGE="${PG_IMAGE:-postgres:19}"

umask 077
mkdir -p "$BACKUP_DIR"
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
name="avisa-${stamp}.dump"
partial="${BACKUP_DIR}/.${name}.partial"
trap 'rm -f "$partial"' EXIT

# The URL goes to the container through the environment, never on a command line.
export BACKUP_DATABASE_URL
docker run --rm --network host --env BACKUP_DATABASE_URL "$PG_IMAGE" \
  sh -c 'exec pg_dump --format=custom --compress=6 --no-password --dbname "$BACKUP_DATABASE_URL"' \
  > "$partial"

# A custom-format dump that pg_restore cannot list is not a backup.
docker run --rm -i "$PG_IMAGE" pg_restore --list < "$partial" > /dev/null

mv "$partial" "${BACKUP_DIR}/${name}"
(cd "$BACKUP_DIR" && sha256sum "$name" > "${name}.sha256")
size="$(wc -c < "${BACKUP_DIR}/${name}")"
echo "avisa-backup: ${name} written (${size} bytes)"

if [ -n "${BACKUP_OFFSITE:-}" ]; then
  if [ -n "${BACKUP_GPG_RECIPIENT:-}" ]; then
    gpg --batch --yes --trust-model always --recipient "$BACKUP_GPG_RECIPIENT" \
      --output "${BACKUP_DIR}/${name}.gpg" --encrypt "${BACKUP_DIR}/${name}"
    rsync --checksum "${BACKUP_DIR}/${name}.gpg" "${BACKUP_DIR}/${name}.sha256" "$BACKUP_OFFSITE/"
    rm -f "${BACKUP_DIR}/${name}.gpg"
  else
    rsync --checksum "${BACKUP_DIR}/${name}" "${BACKUP_DIR}/${name}.sha256" "$BACKUP_OFFSITE/"
  fi
  echo "avisa-backup: copied to ${BACKUP_OFFSITE%%:*}"
fi

# Older dumps go; the newest is always kept, whatever its age.
newest="$(ls -1t "$BACKUP_DIR"/avisa-*.dump | head -n 1)"
find "$BACKUP_DIR" -maxdepth 1 -name 'avisa-*.dump' -mtime "+${BACKUP_KEEP_DAYS}" \
  ! -path "$newest" -print | while read -r old; do
  rm -f "$old" "${old}.sha256"
  echo "avisa-backup: removed $(basename "$old")"
done

# For monitoring: when the last good backup finished (seconds since the epoch).
date -u +%s > "${BACKUP_DIR}/last-success"
