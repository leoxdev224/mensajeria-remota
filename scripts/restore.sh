#!/bin/sh
# Destructive recovery helper for an isolated/new VPS. It deliberately requires
# an exact confirmation value and never runs as part of normal deployment.
set -eu

: "${RESTIC_REPOSITORY:?Set RESTIC_REPOSITORY first}"
: "${RESTIC_PASSWORD_FILE:?Set RESTIC_PASSWORD_FILE first}"
: "${RESTORE_CONFIRM:?Set RESTORE_CONFIRM=shared-messenger-restore}"
[ "$RESTORE_CONFIRM" = shared-messenger-restore ] || {
  echo 'RESTORE_CONFIRM has the wrong value; refusing to overwrite persistent data.' >&2
  exit 1
}

project_name="shared-messenger"

docker compose stop caddy portal desktop
docker compose up -d db

echo 'Restoring PostgreSQL…'
docker compose exec -T db sh -c 'psql -U "$POSTGRES_USER" "$POSTGRES_DB" -v ON_ERROR_STOP=1 -c "DROP SCHEMA public CASCADE; CREATE SCHEMA public;"'
restic dump --tag database "${RESTORE_DATABASE_SNAPSHOT:-latest}" postgresql.sql | docker compose exec -T db sh -c 'psql -U "$POSTGRES_USER" "$POSTGRES_DB" -v ON_ERROR_STOP=1'

restore_volume() {
  volume="$1"
  docker run --rm -i -v "${project_name}_${volume}:/target" alpine:3.20 sh -c 'find /target -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +; tar -xzf - -C /target'
}

echo 'Restoring Chromium profile…'
restic dump --tag chromium-profile "${RESTORE_CHROMIUM_SNAPSHOT:-latest}" chromium-profile.tar.gz | restore_volume chromium-profile
echo 'Restoring WhatsApp Publi Chromium profile…'
restic dump --tag chromium-whatsapp-2-profile "${RESTORE_CHROMIUM_WHATSAPP_2_SNAPSHOT:-latest}" chromium-whatsapp-2-profile.tar.gz | restore_volume chromium-whatsapp-2-profile
echo 'Restoring image library…'
restic dump --tag media "${RESTORE_MEDIA_SNAPSHOT:-latest}" shared-images.tar.gz | restore_volume media-data
echo 'Restoring Caddy state…'
restic dump --tag caddy "${RESTORE_CADDY_SNAPSHOT:-latest}" caddy-data.tar.gz | restore_volume caddy-data

docker compose up -d
echo 'Restore completed. Run scripts/healthcheck.sh and verify logins before opening public traffic.'
