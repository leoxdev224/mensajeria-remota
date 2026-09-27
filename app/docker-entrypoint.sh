#!/bin/sh
set -eu

mkdir -p /data/media
chown -R portal:portal /data/media
exec runuser -u portal -- "$@"

