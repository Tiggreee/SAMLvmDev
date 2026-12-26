#!/usr/bin/env bash
# Respaldo de la base del despliegue con docker compose.
#   ./scripts/backup.sh [carpeta]          (por defecto: backups/)
# Restaurar: ver docs/OPERATIONS.md.
set -euo pipefail

dir="${1:-backups}"
mkdir -p "$dir"
umask 077 # El respaldo contiene correos: solo lo lee quien lo creó.
file="$dir/saml_sso-$(date -u +%Y%m%dT%H%M%SZ).dump"

docker compose exec -T postgres pg_dump -U saml -d saml_sso --format=custom > "$file.partial"
# Un respaldo que no se puede leer no cuenta como respaldo.
docker compose exec -T postgres pg_restore --list < "$file.partial" > /dev/null
mv "$file.partial" "$file"
echo "Respaldo listo: $file"
