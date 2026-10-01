#!/bin/sh
set -eu

base_url="${HEALTHCHECK_URL:-http://127.0.0.1:8080}"
required_services="${HEALTHCHECK_SERVICES:-caddy db desktop portal}"
running_services="$(docker compose ps --status running --services)"

for service in $required_services; do
  echo "$running_services" | grep -qx "$service" || {
    echo "Service is not running: $service" >&2
    exit 1
  }
  container_id="$(docker compose ps -q "$service")"
  health="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$container_id")"
  [ "$health" = healthy ] || {
    echo "Service is not healthy: $service ($health)" >&2
    exit 1
  }
done

curl --fail --silent --show-error --max-time 10 "$base_url/health" >/dev/null
echo 'All services and the HTTP health endpoint are healthy.'
