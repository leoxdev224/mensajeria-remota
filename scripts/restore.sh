#!/bin/bash
# Explicit recovery only. Download and validate every component before stopping
# services or touching existing data. PostgreSQL restore is one transaction.
set -Eeuo pipefail
umask 077
: "${RESTIC_REPOSITORY:?Set RESTIC_REPOSITORY}"
: "${RESTIC_PASSWORD_FILE:?Set RESTIC_PASSWORD_FILE}"
[ "${RESTORE_CONFIRM:-}" = shared-messenger-restore ] || { echo 'Set RESTORE_CONFIRM=shared-messenger-restore' >&2; exit 1; }
project="${BACKUP_PROJECT_NAME:-shared-messenger}"
[[ "$project" =~ ^shared-messenger(-[a-z0-9-]+)?$ ]] || exit 1
compose=(docker compose -p "$project" -f docker-compose.yml)
case "${DEPLOYMENT_MODE:-hostinger}" in
  hostinger) compose+=(-f docker-compose.hostinger.yml);;
  standalone) compose+=(-f docker-compose.vps.yml);;
  local) ;;
  *) exit 1;;
esac
script_directory="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
stage="$(mktemp -d)"
trap 'rm -rf -- "$stage"' EXIT
restic dump --tag "$project,secure-bundle" "${RESTORE_SNAPSHOT:-latest}" bundle.tar.gz > "$stage/bundle.tar.gz"
python3 "$script_directory/validate-backup.py" "$stage"
# Preserve the active environment unless explicitly restoring secrets too.
if [ ! -f .env ] || [ "${RESTORE_ENV:-false}" = true ]; then
  cp "$stage/config.env" .env
  chmod 600 .env
elif ! cmp -s .env "$stage/config.env"; then
  echo 'Environment differs. Review the backup secrets and use RESTORE_ENV=true on an isolated recovery host.' >&2
  exit 1
fi
"${compose[@]}" config --quiet
for volume in chromium-profile chromium-whatsapp-2-profile media-data; do
  docker volume create "${project}_${volume}" >/dev/null
done
if [ -f "$stage/caddy-data.tar.gz" ]; then docker volume create "${project}_caddy-data" >/dev/null; fi
"${compose[@]}" stop -t 30 portal desktop
"${compose[@]}" up -d db
"${compose[@]}" run --rm --no-deps migrate
"${compose[@]}" exec -T db sh -c 'psql -U "$POSTGRES_USER" "$POSTGRES_DB" --single-transaction -v ON_ERROR_STOP=1' < "$stage/database.sql"
for volume in chromium-profile chromium-whatsapp-2-profile media-data; do
  target="${project}_${volume}"
  docker volume inspect "$target" >/dev/null
  docker run --rm -i -v "$target:/target" alpine:3.22 sh -ec 'find /target -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +; tar -xzf - -C /target' < "$stage/${volume}.tar.gz"
done
if [ -f "$stage/caddy-data.tar.gz" ]; then
  docker volume inspect "${project}_caddy-data" >/dev/null
  docker run --rm -i -v "${project}_caddy-data:/target" alpine:3.22 sh -ec 'find /target -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +; tar -xzf - -C /target' < "$stage/caddy-data.tar.gz"
fi
"${compose[@]}" up -d
echo 'Restore completed. Verify health, accounts, roles and browser sessions.'
