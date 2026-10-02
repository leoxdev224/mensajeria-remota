#!/bin/sh
set -eu

import_dir="${1:-/root/mensajeria-import}"
project_dir="${2:-/opt/mensajeria-remota}"

archives='Faltan 30 para bono (1).zip
Estamos activos (1).zip
Bono 100_ (1).zip
Fichas extra (1).zip'
pdf_name='TEXTOS (1).pdf'

command -v unzip >/dev/null 2>&1 || {
  echo 'Missing unzip. Install it with: apt-get update && apt-get install -y unzip' >&2
  exit 1
}
command -v docker >/dev/null 2>&1 || {
  echo 'Docker is required.' >&2
  exit 1
}
[ -d "$project_dir" ] || { echo "Project directory not found: $project_dir" >&2; exit 1; }
[ -d "$import_dir" ] || { echo "Import directory not found: $import_dir" >&2; exit 1; }

temporary_dir="$(mktemp -d)"
trap 'rm -rf "$temporary_dir"' EXIT INT TERM
photos_dir="$temporary_dir/Fotos organizadas"
mkdir -p "$photos_dir" "$temporary_dir/documentos"

validate_archive() {
  archive_path="$1"
  [ -f "$archive_path" ] || { echo "Missing archive: $archive_path" >&2; exit 1; }
  unzip -Z1 "$archive_path" | while IFS= read -r entry; do
    case "$entry" in
      /*|../*|*/../*|*/..|?:*)
        echo "Unsafe archive path in $archive_path: $entry" >&2
        exit 1
        ;;
    esac
  done
}

printf '%s\n' "$archives" | while IFS= read -r archive_name; do
  archive_path="$import_dir/$archive_name"
  validate_archive "$archive_path"
  unzip -q -o "$archive_path" -d "$photos_dir"
done

unexpected="$(find "$photos_dir" -type f ! \( -iname '*.png' -o -iname '*.jpg' -o -iname '*.jpeg' -o -iname '*.gif' -o -iname '*.webp' \) -print -quit)"
[ -z "$unexpected" ] || { echo "Unexpected non-image file: $unexpected" >&2; exit 1; }

image_count="$(find "$photos_dir" -type f | wc -l | tr -d ' ')"
[ "$image_count" -eq 185 ] || { echo "Expected 185 images, found $image_count" >&2; exit 1; }

pdf_source="$import_dir/$pdf_name"
[ -f "$pdf_source" ] || { echo "Missing PDF: $pdf_source" >&2; exit 1; }
magic="$(LC_ALL=C head -c 5 "$pdf_source")"
[ "$magic" = '%PDF-' ] || { echo 'TEXTOS file is not a valid PDF.' >&2; exit 1; }
cp "$pdf_source" "$temporary_dir/documentos/TEXTOS.pdf"

cd "$project_dir"
portal_id="$(docker compose -f docker-compose.yml -f docker-compose.hostinger.yml ps -q portal)"
[ -n "$portal_id" ] || { echo 'Portal container is not running.' >&2; exit 1; }

docker exec "$portal_id" mkdir -p '/data/media/Fotos organizadas' /data/media/documentos
docker cp "$photos_dir/." "$portal_id:/data/media/Fotos organizadas/"
docker cp "$temporary_dir/documentos/TEXTOS.pdf" "$portal_id:/data/media/documentos/TEXTOS.pdf"
docker exec "$portal_id" sh -c "find '/data/media/Fotos organizadas' /data/media/documentos -type d -exec chmod 755 {} + && find '/data/media/Fotos organizadas' /data/media/documentos -type f -exec chmod 644 {} +"

echo "Imported $image_count organized images and TEXTOS.pdf into the persistent media volume."
