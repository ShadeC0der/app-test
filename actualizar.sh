#!/bin/bash
# Actualiza la app en un servidor ya instalado: descarga los últimos cambios de GitHub y reinicia.
# Uso: sudo bash /opt/app/actualizar.sh
set -euo pipefail
export PATH="/usr/local/bin:${PATH}"

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "${APP_DIR}"

git config --global --add safe.directory "${APP_DIR}" 2>/dev/null || true
git pull --ff-only
bash install.sh
