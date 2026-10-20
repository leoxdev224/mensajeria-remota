#!/bin/bash
# Local plaintext staging is private (0700), removed on exit; restic encrypts
# the single complete bundle before sending it to the remote repository.
set -Eeuo pipefail
umask 077
: "${RESTIC_REPOSITORY:?Set RESTIC_REPOSITORY}"
: "${RESTIC_PASSWORD_FILE:?Set RESTIC_PASSWORD_FILE}"
project="${BACKUP_PROJECT_NAME:-shared-messenger}"
[[ "$project" =~ ^shared-messenger(-[a-z0-9-]+)?$ ]] || { echo 'Invalid project name' >&2; exit 1; }
compose=(docker compose -p "$project" -f docker-compose.yml)
case "${DEPLOYMENT_MODE:-hostinger}" in
  hostinger) compose+=(-f docker-compose.hostinger.yml);;
  standalone) compose+=(-f docker-compose.vps.yml);;
  local) ;;
  *) echo 'Invalid DEPLOYMENT_MODE' >&2; exit 1;;
esac
script_directory="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
stage="$(mktemp -d)"
paused=()
cleanup() {
  local result=$?
  trap - EXIT
  if [ "${#paused[@]}" -gt 0 ]; then
    "${compose[@]}" start "${paused[@]}" || result=1
  fi
  rm -rf -- "$stage"
  exit "$result"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
for service in portal desktop; do
  if "${compose[@]}" ps --status running --services | grep -qx "$service"; then paused+=("$service"); fi
done
if [ "${#paused[@]}" -gt 0 ]; then "${compose[@]}" stop -t 30 "${paused[@]}"; fi
"${compose[@]}" exec -T db sh -c 'pg_dump --clean --if-exists --no-owner -U "$POSTGRES_USER" "$POSTGRES_DB"' > "$stage/database.sql"
[ -s "$stage/database.sql" ] && grep -q 'PostgreSQL database dump complete' "$stage/database.sql"
files=(database.sql)
for volume in chromium-profile chromium-whatsapp-2-profile media-data; do
  docker volume inspect "${project}_${volume}" >/dev/null
  # Browser singleton links point into /tmp and are not portable session data.
  docker run --rm -v "${project}_${volume}:/source:ro" alpine:3.22 tar -C /source --exclude=./SingletonLock --exclude=./SingletonSocket --exclude=./SingletonCookie -czf - . > "$stage/${volume}.tar.gz"
  gzip -t "$stage/${volume}.tar.gz"
  tar -tzf "$stage/${volume}.tar.gz" >/dev/null
  files+=("${volume}.tar.gz")
done
if docker volume inspect "${project}_caddy-data" >/dev/null 2>&1; then
  docker run --rm -v "${project}_caddy-data:/source:ro" alpine:3.22 tar -C /source -czf - . > "$stage/caddy-data.tar.gz"
  gzip -t "$stage/caddy-data.tar.gz"
  files+=(caddy-data.tar.gz)
fi
[ -f .env ] || { echo 'Missing .env; a recoverable backup needs its secrets.' >&2; exit 1; }
cp .env "$stage/config.env"
files+=(config.env)
printf 'shared-messenger-bundle-v1\n' > "$stage/format"
files+=(format)
# The coherent snapshot is now entirely in private staging. Resume service
# before packaging, validating, uploading, pruning or checking remote storage.
if [ "${#paused[@]}" -gt 0 ]; then
  "${compose[@]}" start "${paused[@]}"
  paused=()
fi
tar -C "$stage" -czf "$stage/bundle.tar.gz" "${files[@]}"
gzip -t "$stage/bundle.tar.gz"
# Validate the exact complete bundle that will be encrypted. Remove only the
# generated staging components so the validator can re-extract into this stage.
for component in "${files[@]}"; do rm -- "$stage/$component"; done
python3 "$script_directory/validate-backup.py" "$stage"
restic backup --stdin --stdin-filename bundle.tar.gz --tag "$project" --tag secure-bundle < "$stage/bundle.tar.gz"
restic forget --tag "$project,secure-bundle" --keep-daily 7 --keep-weekly 4 --keep-monthly 6 --prune
restic check --read-data-subset="${RESTIC_CHECK_SUBSET:-1/20}"
echo 'Encrypted complete backup verified.'

