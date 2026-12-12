#!/bin/bash
# Instala y levanta la app en Amazon Linux 2023.
# Lo ejecuta el User data de la plantilla de lanzamiento (como root) después de clonar el repo en /opt/app.
# Es idempotente: se puede volver a correr sin romper nada.
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_USER="eva4"
SERVICE="eva4-app"
NODE_MAJOR="22"
NODE_DIR="/usr/local/lib/nodejs"
PARAM_PATH="/eva4"
export PATH="/usr/local/bin:${PATH}"
# cloud-init ejecuta el User data sin HOME: npm lo necesita para su caché.
export HOME="${HOME:-/root}"

log() { echo "[install] $*"; }

if [ "$(id -u)" -ne 0 ]; then
  echo "Ejecuta este script como root (sudo bash install.sh)." >&2
  exit 1
fi

# --- Región desde el servicio de metadatos (IMDSv2) ---------------------------
TOKEN="$(curl -sS --max-time 2 -X PUT http://169.254.169.254/latest/api/token \
  -H 'X-aws-ec2-metadata-token-ttl-seconds: 300' || true)"
REGION="$(curl -sS --max-time 2 -H "X-aws-ec2-metadata-token: ${TOKEN}" \
  http://169.254.169.254/latest/meta-data/placement/region || true)"
REGION="${REGION:-us-east-1}"
log "Región: ${REGION}"

# --- Node.js ------------------------------------------------------------------
node_ok() {
  command -v node >/dev/null 2>&1 && [ "$(node -p 'process.versions.node.split(".")[0]')" -ge 20 ]
}

if node_ok; then
  log "Node.js $(node -v) ya instalado."
else
  case "$(uname -m)" in
    x86_64) ARCH="x64" ;;
    aarch64) ARCH="arm64" ;;
    *) echo "Arquitectura no soportada: $(uname -m)" >&2; exit 1 ;;
  esac
  BASE="https://nodejs.org/dist/latest-v${NODE_MAJOR}.x"
  SUMS="$(curl -fsSL "${BASE}/SHASUMS256.txt")"
  FILE="$(echo "${SUMS}" | awk -v f="linux-${ARCH}.tar.gz" '$2 ~ (f "$") {print $2; exit}')"
  log "Descargando ${FILE}..."
  curl -fsSL -o "/tmp/${FILE}" "${BASE}/${FILE}"
  (cd /tmp && echo "${SUMS}" | grep " ${FILE}\$" | sha256sum -c -)   # verifica integridad
  rm -rf "${NODE_DIR}" && mkdir -p "${NODE_DIR}"
  tar -xzf "/tmp/${FILE}" -C "${NODE_DIR}" --strip-components=1
  rm -f "/tmp/${FILE}"
  ln -sf "${NODE_DIR}/bin/node" /usr/local/bin/node
  ln -sf "${NODE_DIR}/bin/npm" /usr/local/bin/npm
  ln -sf "${NODE_DIR}/bin/npx" /usr/local/bin/npx
  # sudo en Amazon Linux no incluye /usr/local/bin en su PATH: así funciona "sudo node ...".
  [ -e /usr/bin/node ] || ln -s "${NODE_DIR}/bin/node" /usr/bin/node
  [ -e /usr/bin/npm ] || ln -s "${NODE_DIR}/bin/npm" /usr/bin/npm
  log "Node.js $(node -v) instalado."
fi
NODE_BIN="$(command -v node)"

# --- Usuario de sistema sin login para correr la app (mínimo privilegio) -------
if ! id -u "${APP_USER}" >/dev/null 2>&1; then
  useradd --system --no-create-home --home-dir "${APP_DIR}" --shell /sbin/nologin "${APP_USER}"
  log "Usuario de sistema ${APP_USER} creado."
fi

# --- Dependencias -------------------------------------------------------------
cd "${APP_DIR}"
log "Instalando dependencias..."
npm ci --omit=dev --no-audit --no-fund

# --- Certificado de Amazon RDS para verificar la conexión cifrada --------------
mkdir -p certs
if curl -fsSL -o certs/rds-global-bundle.pem https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem; then
  log "Certificado de RDS descargado."
else
  log "AVISO: no se pudo descargar el certificado de RDS; la conexión irá cifrada sin verificar el servidor."
fi

# --- Configuración desde Parameter Store --------------------------------------
if [ -f .env ]; then
  log ".env ya existe; se conserva."
else
  log "Leyendo configuración desde Parameter Store (${PARAM_PATH})..."
  if ! PARAMS="$(aws ssm get-parameters-by-path --path "${PARAM_PATH}" --with-decryption \
      --region "${REGION}" --query 'Parameters[].[Name,Value]' --output text)"; then
    echo "No se pudo leer Parameter Store. ¿La instancia tiene el perfil LabInstanceProfile?" >&2
    echo "Si el laboratorio bloquea Parameter Store, usa el plan B (scripts/preparar-aws.sh lo genera)." >&2
    exit 1
  fi
  if [ -z "${PARAMS}" ]; then
    echo "No hay parámetros en ${PARAM_PATH}. Ejecuta primero scripts/preparar-aws.sh desde eva4-prueba." >&2
    exit 1
  fi
  FALTAN=""
  for P in DB_HOST DB_NAME DB_USER DB_PASSWORD SESSION_SECRET; do
    grep -q "^${PARAM_PATH}/${P}"$'\t' <<<"${PARAMS}" || FALTAN="${FALTAN} ${P}"
  done
  if [ -n "${FALTAN}" ]; then
    echo "Faltan parámetros en Parameter Store:${FALTAN}. Ejecuta scripts/preparar-aws.sh." >&2
    exit 1
  fi
  umask 077
  {
    echo "${PARAMS}" | while IFS=$'\t' read -r NAME VALUE; do
      printf "%s='%s'\n" "${NAME#${PARAM_PATH}/}" "${VALUE}"
    done
    grep -q "^${PARAM_PATH}/PORT"$'\t' <<<"${PARAMS}" || echo "PORT=3000"
    echo "AWS_REGION=${REGION}"
    echo "DB_SSL=require"
    echo "NODE_ENV=production"
  } > .env
  umask 022
  log ".env generado."
fi

# --- Permisos: el código es de root (solo lectura para la app) -----------------
mkdir -p uploads
chown -R root:root "${APP_DIR}"
chmod -R go-w "${APP_DIR}"
chown "${APP_USER}:${APP_USER}" .env uploads
chmod 600 .env
chmod 750 uploads

# --- Servicio systemd ---------------------------------------------------------
cat > "/etc/systemd/system/${SERVICE}.service" <<EOF
[Unit]
Description=EVA4 - Gestion de Documentos
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${APP_USER}
Group=${APP_USER}
WorkingDirectory=${APP_DIR}
Environment=NODE_ENV=production
ExecStart=${NODE_BIN} ${APP_DIR}/server.js
Restart=always
RestartSec=5
# Endurecimiento del servicio
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=${APP_DIR}/uploads

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable "${SERVICE}"
systemctl restart "${SERVICE}"

# --- Verificación -------------------------------------------------------------
for i in $(seq 1 30); do
  if curl -fsS --max-time 2 http://localhost:3000/health >/dev/null; then
    log "App funcionando: $(curl -fsS http://localhost:3000/health)"
    # Revisión de BD y S3: solo informa (no detiene la instalación; /health no depende de la BD).
    log "Diagnóstico de la conexión con la base de datos y S3:"
    "${NODE_BIN}" scripts/diagnostico.js || log "AVISO: revisa las fallas de arriba (sudo node scripts/diagnostico.js para repetir)."
    exit 0
  fi
  sleep 2
done

echo "La app no respondió en /health. Últimas líneas del servicio:" >&2
journalctl -u "${SERVICE}" -n 50 --no-pager >&2 || true
exit 1
