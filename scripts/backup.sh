#!/bin/sh
# Encrypted, streaming backup for a VPS. Requires restic and a configured
# RESTIC_REPOSITORY plus RESTIC_PASSWORD_FILE in the invoking shell.
set -eu

: "${RESTIC_REPOSITORY:?Set RESTIC_REPOSITORY first}"
: "${RESTIC_PASSWORD_FILE:?Set RESTIC_PASSWORD_FILE first}"

compose="docker compose"
project_name="shared-messenger"
desktop_stopped=0

restart_desktop() {
  if [ "$desktop_stopped" -eq 1 ]; then
    $compose start desktop >/dev/null
  fi
}
trap restart_desktop EXIT INT TERM

echo 'Backing up PostgreSQL…'
$compose exec -T db sh -c 'pg_dump -U "$POSTGRES_USER" "$POSTGRES_DB"' \
  | restic backup --stdin --stdin-filename postgresql.sql --tag "${project_name}" --tag database

echo 'Backing up Chromium profile…'
if $compose ps --status running --services | grep -qx desktop; then
  echo 'Pausing the remote desktop for a consistent Chromium profile snapshot…'
  $compose stop -t 30 desktop >/dev/null
  desktop_stopped=1
fi
docker run --rm -v "${project_name}_chromium-profile:/source:ro" alpine:3.20 \
  tar -C /source -czf - . \
  | restic backup --stdin --stdin-filename chromium-profile.tar.gz --tag "${project_name}" --tag chromium-profile

echo 'Backing up WhatsApp Publi Chromium profile…'
docker run --rm -v "${project_name}_chromium-whatsapp-2-profile:/source:ro" alpine:3.20 \
  tar -C /source -czf - . \
  | restic backup --stdin --stdin-filename chromium-whatsapp-2-profile.tar.gz --tag "${project_name}" --tag chromium-whatsapp-2-profile

echo 'Backing up shared image library…'
docker run --rm -v "${project_name}_media-data:/source:ro" alpine:3.20 \
  tar -C /source -czf - . \
  | restic backup --stdin --stdin-filename shared-images.tar.gz --tag "${project_name}" --tag media

echo 'Backing up Caddy certificate state…'
docker run --rm -v "${project_name}_caddy-data:/source:ro" alpine:3.20 \
  tar -C /source -czf - . \
  | restic backup --stdin --stdin-filename caddy-data.tar.gz --tag "${project_name}" --tag caddy

for component in database chromium-profile chromium-whatsapp-2-profile media caddy; do
  restic forget --keep-daily 7 --keep-weekly 4 --keep-monthly 6 --prune \
    --tag "${project_name},${component}"
done
restart_desktop
desktop_stopped=0
restic check --read-data-subset="${RESTIC_CHECK_SUBSET:-1/20}"
echo 'Encrypted backup completed.'

