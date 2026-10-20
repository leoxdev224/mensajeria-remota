#!/bin/bash
# Exercise the real encrypted restic pipeline with an isolated Docker stub.
# No Docker socket, production database or named volumes are used by this test.
set -Eeuo pipefail
repo="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
fixture="$(mktemp -d)"
trap 'rm -rf -- "$fixture"' EXIT
export FIXTURE="$fixture" TRACE="$fixture/trace"
export RESTIC_REPOSITORY="$fixture/restic" RESTIC_PASSWORD_FILE="$fixture/password"
export BACKUP_PROJECT_NAME=shared-messenger-test DEPLOYMENT_MODE=local
export RESTORE_CONFIRM=shared-messenger-restore
mkdir -p "$fixture/bin" "$fixture/source/nested" "$fixture/restored" "$fixture/project"
printf 'private test password\n' > "$fixture/password"
printf 'private fixture\n' > "$fixture/source/nested/photo.txt"
printf 'JWT_SECRET=isolated-fixture-only\n' > "$fixture/project/.env"
printf '%s\n' '-- PostgreSQL database dump' 'SELECT 1;' '-- PostgreSQL database dump complete' > "$fixture/database.sql"
cat > "$fixture/bin/docker" <<'STUB'
#!/bin/bash
set -Eeuo pipefail
printf '%s\n' "$*" >> "$TRACE"
case "$1" in
  volume)
    [[ "$*" != *caddy-data* ]] || exit 1
    exit 0;;
  compose)
    if [[ "$*" == *'ps --status running --services'* ]]; then printf 'portal\ndesktop\n';
    elif [[ "$*" == *pg_dump* ]]; then
      if [ "${FAIL_DUMP:-false}" = true ]; then printf '%s\n' '-- incomplete'; exit 23; fi
      cat "$FIXTURE/database.sql"
    elif [[ "$*" == *psql* ]]; then cat > "$FIXTURE/restored/database.sql";
    fi;;
  run)
    if [[ "$*" == *:/source:ro* ]]; then
      if [ "${FAIL_VOLUME:-false}" = true ]; then printf 'incomplete archive'; exit 24; fi
      tar -C "$FIXTURE/source" -czf - .
    elif [[ "$*" == *:/target* ]]; then
      target=''
      for value in "$@"; do [[ "$value" != *:/target ]] || target="${value%:/target}"; done
      [[ "$target" =~ ^shared-messenger-test_[a-z0-9-]+$ ]]
      mkdir -p "$FIXTURE/restored/$target"
      tar -xzf - -C "$FIXTURE/restored/$target"
    fi;;
  *) exit 1;;
esac
STUB
chmod 700 "$fixture/bin/docker"
export PATH="$fixture/bin:$PATH"
real_restic="$(command -v restic)"
export REAL_RESTIC="$real_restic"
cat > "$fixture/bin/restic" <<'RESTIC_STUB'
#!/bin/bash
printf 'RESTIC %s\n' "$*" >> "$TRACE"
exec "$REAL_RESTIC" "$@"
RESTIC_STUB
chmod 700 "$fixture/bin/restic"
cd "$fixture/project"
restic init --quiet

# A failed dump must not create a snapshot and must restart paused services.
if FAIL_DUMP=true bash "$repo/scripts/backup.sh" > "$fixture/failure.log" 2>&1; then
  echo 'FAIL: failed producer was accepted' >&2; exit 1
fi
grep -q 'start portal desktop' "$TRACE"
restic snapshots --json | python3 -c 'import json,sys; assert not json.load(sys.stdin)'
echo 'PASS: failed pg_dump creates no snapshot and restarts services'
if FAIL_VOLUME=true bash "$repo/scripts/backup.sh" > "$fixture/volume-failure.log" 2>&1; then
  echo 'FAIL: failed volume producer was accepted' >&2; exit 1
fi
restic snapshots --json | python3 -c 'import json,sys; assert not json.load(sys.stdin)'
echo 'PASS: failed volume export creates no snapshot'

# Success must be one encrypted bundle with all mutually consistent components.
bash "$repo/scripts/backup.sh" > "$fixture/backup.log" 2>&1
python3 - "$TRACE" <<'PY'
import pathlib,sys
lines=pathlib.Path(sys.argv[1]).read_text().splitlines()
backup=next(i for i,line in enumerate(lines) if line.startswith('RESTIC backup '))
starts=[i for i,line in enumerate(lines) if 'start portal desktop' in line]
assert starts and starts[-1]<backup, 'services must resume before remote backup/prune/check'
PY
restic snapshots --json | python3 -c 'import json,sys; assert len(json.load(sys.stdin)) == 1'
good_snapshot="$(restic snapshots --json | python3 -c 'import json,sys; print(json.load(sys.stdin)[0]["id"])')"
bash "$repo/scripts/restore.sh" > "$fixture/restore.log" 2>&1
cmp "$fixture/database.sql" "$fixture/restored/database.sql"
for volume in chromium-profile chromium-whatsapp-2-profile media-data; do
  cmp "$fixture/source/nested/photo.txt" "$fixture/restored/shared-messenger-test_$volume/nested/photo.txt"
done
grep -q -- '--single-transaction' "$TRACE"
echo 'PASS: encrypted backup/restore roundtrip and transactional SQL restore'

# A corrupt latest snapshot must fail before stopping services or importing data.
printf 'corrupt bundle' | restic backup --quiet --stdin --stdin-filename bundle.tar.gz --tag shared-messenger-test --tag secure-bundle
: > "$TRACE"
if bash "$repo/scripts/restore.sh" > "$fixture/invalid.log" 2>&1; then
  echo 'FAIL: corrupt backup accepted' >&2; exit 1
fi
! grep -Eq '^(compose|volume|run) ' "$TRACE"
echo 'PASS: corrupt snapshot causes no Docker mutations'

# The validator must reject crafted links even when outer gzip/tar are valid.
mkdir "$fixture/unsafe"
restic dump "$good_snapshot" bundle.tar.gz > "$fixture/unsafe/bundle.tar.gz"
python3 "$repo/scripts/validate-backup.py" "$fixture/unsafe" >/dev/null
python3 - "$fixture/unsafe" <<'PY'
import pathlib,sys,tarfile
root=pathlib.Path(sys.argv[1])
with tarfile.open(root/'media-data.tar.gz','w:gz') as tar:
    link=tarfile.TarInfo('escape'); link.type=tarfile.SYMTYPE; link.linkname='/etc'; tar.addfile(link)
with tarfile.open(root/'bundle.tar.gz','w:gz') as tar:
    for name in ['format','config.env','database.sql','chromium-profile.tar.gz','chromium-whatsapp-2-profile.tar.gz','media-data.tar.gz']:
        tar.add(root/name, arcname=name)
for path in root.iterdir():
    if path.name != 'bundle.tar.gz': path.unlink()
PY
if python3 "$repo/scripts/validate-backup.py" "$fixture/unsafe" > "$fixture/unsafe.log" 2>&1; then
  echo 'FAIL: unsafe archive link accepted' >&2; exit 1
fi
echo 'PASS: unsafe archive links rejected before extraction into volumes'
