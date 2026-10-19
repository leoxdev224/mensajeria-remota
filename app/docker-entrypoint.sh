#!/bin/sh
set -eu

mkdir -p /data/media /tmp/portal-uploads
exec "$@"

