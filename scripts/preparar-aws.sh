#!/bin/bash
# Prepara en UN solo paso todo lo que la app necesita en AWS antes de lanzar los servidores:
#   1. Crea (o actualiza) el usuario de base de datos app_user con privilegios mínimos.
#   2. Carga las tablas y permisos de schema.sql.
#   3. Crea los usuarios iniciales de la app (admin y lector) si no existen.
#   4. Guarda la configuración en Parameter Store (/eva4/*).
#
# Se ejecuta UNA vez desde el servidor de prueba (eva4-prueba), que está en la VPC y llega a RDS:
#   git clone https://github.com/ShadeC0der/app-test.git
#   bash app-test/scripts/preparar-aws.sh
#
# Detecta solo el endpoint de RDS (eva4-db) y el bucket (eva4-documentos-*). Lo único que pide
# es la contraseña de dbadmin. Se puede volver a ejecutar sin romper nada: reutiliza las
# contraseñas que ya estén en Parameter Store y no cambia la clave de usuarios que ya existen.
#
# Variables opcionales (para no responder preguntas):
#   DB_HOST, DBADMIN_PASSWORD, S3_BUCKET, ADMIN_PASSWORD, LECTOR_PASSWORD, AWS_REGION
set -euo pipefail

PARAM_PATH="/eva4"
DB_NAME="appdb"
DB_ADMIN="dbadmin"
DB_APP_USER="app_user"
DB_INSTANCE="eva4-db"
APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

log()   { echo -e "\033[1;34m[preparar]\033[0m $*"; }
aviso() { echo -e "\033[1;33m[aviso]\033[0m $*" >&2; }
error() { echo -e "\033[1;31m[error]\033[0m $*" >&2; exit 1; }
clave_aleatoria() { openssl rand -hex "${1:-16}"; }

command -v aws >/dev/null || error "No está la CLI de AWS. Ejecuta esto en un servidor Amazon Linux 2023 (eva4-prueba)."

# --- Región -------------------------------------------------------------------
if [ -z "${AWS_REGION:-}" ]; then
  TOKEN="$(curl -sS --max-time 2 -X PUT http://169.254.169.254/latest/api/token \
    -H 'X-aws-ec2-metadata-token-ttl-seconds: 60' 2>/dev/null || true)"
  AWS_REGION="$(curl -sS --max-time 2 -H "X-aws-ec2-metadata-token: ${TOKEN}" \
    http://169.254.169.254/latest/meta-data/placement/region 2>/dev/null || true)"
fi
export AWS_REGION="${AWS_REGION:-us-east-1}"
export AWS_DEFAULT_REGION="${AWS_REGION}"
log "Región: ${AWS_REGION}"

# --- Cliente de PostgreSQL ----------------------------------------------------
if ! command -v psql >/dev/null; then
  log "Instalando el cliente de PostgreSQL..."
  sudo dnf install -y -q postgresql16 || sudo dnf install -y -q postgresql15
fi

# --- Datos de conexión (autodetectados cuando se puede) -----------------------
if [ -z "${DB_HOST:-}" ]; then
  DB_HOST="$(aws rds describe-db-instances --db-instance-identifier "${DB_INSTANCE}" \
    --query 'DBInstances[0].Endpoint.Address' --output text 2>/dev/null || true)"
  [ "${DB_HOST}" = "None" ] && DB_HOST=""
  if [ -n "${DB_HOST}" ]; then
    log "Endpoint de RDS detectado: ${DB_HOST}"
  else
    read -rp "Endpoint de RDS (termina en .rds.amazonaws.com): " DB_HOST
  fi
fi
[ -n "${DB_HOST}" ] || error "Falta el endpoint de RDS."

if [ -z "${S3_BUCKET:-}" ]; then
  mapfile -t BUCKETS < <(aws s3api list-buckets \
    --query "Buckets[?starts_with(Name, 'eva4-documentos-')].Name" --output text 2>/dev/null | tr '\t' '\n' | sed '/^$/d')
  if [ "${#BUCKETS[@]}" -eq 1 ]; then
    S3_BUCKET="${BUCKETS[0]}"
    log "Bucket S3 detectado: ${S3_BUCKET}"
  else
    [ "${#BUCKETS[@]}" -gt 1 ] && log "Buckets encontrados: ${BUCKETS[*]}"
    read -rp "Nombre del bucket S3 de documentos: " S3_BUCKET
  fi
fi
[ -n "${S3_BUCKET}" ] || error "Falta el nombre del bucket S3."

if [ -z "${DBADMIN_PASSWORD:-}" ]; then
  read -rsp "Contraseña de ${DB_ADMIN} (la que pusiste al crear RDS): " DBADMIN_PASSWORD
  echo
fi

# --- Certificado de RDS: conexión cifrada y verificada -------------------------
CA="$(mktemp)"
trap 'rm -f "${CA}"' EXIT
curl -fsSL -o "${CA}" https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem \
  || error "No se pudo descargar el certificado de RDS (¿el servidor tiene salida a internet?)."

export PGPASSWORD="${DBADMIN_PASSWORD}"
CONEXION="host=${DB_HOST} port=5432 dbname=${DB_NAME} user=${DB_ADMIN} sslmode=verify-full sslrootcert=${CA} connect_timeout=10"
psql_admin() { psql "${CONEXION}" -v ON_ERROR_STOP=1 -q "$@"; }

log "Probando la conexión a RDS como ${DB_ADMIN}..."
psql_admin -c 'SELECT 1' >/dev/null || error "No se pudo conectar a RDS. Revisa: contraseña de ${DB_ADMIN}, que eva4-db esté Available, que este servidor esté en eva4-sg-app y que eva4-sg-db acepte 5432 desde eva4-sg-app."

# --- Contraseñas: se reutilizan las que ya estén en Parameter Store ------------
leer_param() {
  aws ssm get-parameter --name "${PARAM_PATH}/$1" --with-decryption \
    --query Parameter.Value --output text 2>/dev/null || true
}
APP_DB_PASSWORD="$(leer_param DB_PASSWORD)"
SESSION_SECRET="$(leer_param SESSION_SECRET)"
if [ -n "${APP_DB_PASSWORD}" ]; then
  log "Se reutiliza la contraseña de ${DB_APP_USER} que ya está en Parameter Store."
else
  APP_DB_PASSWORD="$(clave_aleatoria 20)"
fi
[ "${#SESSION_SECRET}" -ge 32 ] || SESSION_SECRET="$(clave_aleatoria 32)"

# --- 1. Usuario de la app en la base de datos (mínimo privilegio) --------------
log "Creando/actualizando el usuario ${DB_APP_USER}..."
export APP_DB_PASSWORD
psql_admin <<'SQL'
\getenv app_pw APP_DB_PASSWORD
SELECT format('CREATE ROLE app_user LOGIN PASSWORD %L', :'app_pw')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_user') \gexec
ALTER ROLE app_user WITH LOGIN PASSWORD :'app_pw';
GRANT CONNECT ON DATABASE appdb TO app_user;
GRANT USAGE ON SCHEMA public TO app_user;
SQL

# --- 2. Tablas y permisos ------------------------------------------------------
log "Cargando schema.sql..."
psql_admin -f "${APP_DIR}/schema.sql"

# --- 3. Usuarios iniciales de la app -------------------------------------------
# El hash bcrypt se calcula en PostgreSQL (pgcrypto); es compatible con bcryptjs de la app.
GENERADAS=()
[ -n "${ADMIN_PASSWORD:-}" ]  || { ADMIN_PASSWORD="$(clave_aleatoria 8)";  GENERADAS+=(admin); }
[ -n "${LECTOR_PASSWORD:-}" ] || { LECTOR_PASSWORD="$(clave_aleatoria 8)"; GENERADAS+=(lector); }
[ "${#ADMIN_PASSWORD}" -ge 10 ] && [ "${#LECTOR_PASSWORD}" -ge 10 ] \
  || error "ADMIN_PASSWORD y LECTOR_PASSWORD deben tener al menos 10 caracteres."
export ADMIN_PASSWORD LECTOR_PASSWORD
log "Creando los usuarios iniciales de la app..."
CREADOS="$(psql_admin -At <<'SQL'
\getenv admin_pw ADMIN_PASSWORD
\getenv lector_pw LECTOR_PASSWORD
CREATE EXTENSION IF NOT EXISTS pgcrypto;
INSERT INTO usuarios (username, password_hash, rol) VALUES
  ('admin',  crypt(:'admin_pw',  gen_salt('bf', 12)), 'admin'),
  ('lector', crypt(:'lector_pw', gen_salt('bf', 12)), 'consulta')
ON CONFLICT (username) DO NOTHING
RETURNING username;
SQL
)"

# --- 4. Parameter Store --------------------------------------------------------
log "Guardando la configuración en Parameter Store (${PARAM_PATH})..."
SSM_OK=1
guardar_param() {  # nombre tipo valor
  aws ssm put-parameter --name "${PARAM_PATH}/$1" --type "$2" --value "$3" --overwrite >/dev/null 2>&1 || SSM_OK=0
}
guardar_param DB_HOST        String       "${DB_HOST}"
guardar_param DB_PORT        String       "5432"
guardar_param DB_NAME        String       "${DB_NAME}"
guardar_param DB_USER        String       "${DB_APP_USER}"
guardar_param DB_PASSWORD    SecureString "${APP_DB_PASSWORD}"
guardar_param S3_BUCKET      String       "${S3_BUCKET}"
guardar_param SESSION_SECRET SecureString "${SESSION_SECRET}"

echo
if [ "${SSM_OK}" -eq 1 ]; then
  log "Listo. Parámetros guardados:"
  aws ssm get-parameters-by-path --path "${PARAM_PATH}" --query 'Parameters[].[Name,Type]' --output table
else
  # Plan B: el laboratorio bloquea Parameter Store. Se genera el User data con el .env incluido.
  PLAN_B="${HOME}/eva4-user-data-plan-b.sh"
  ( umask 077; cat > "${PLAN_B}" <<EOF
#!/bin/bash
set -euxo pipefail
dnf install -y git
git clone https://github.com/ShadeC0der/app-test.git /opt/app
cat > /opt/app/.env <<'ENV'
DB_HOST='${DB_HOST}'
DB_PORT='5432'
DB_NAME='${DB_NAME}'
DB_USER='${DB_APP_USER}'
DB_PASSWORD='${APP_DB_PASSWORD}'
S3_BUCKET='${S3_BUCKET}'
SESSION_SECRET='${SESSION_SECRET}'
PORT=3000
AWS_REGION=${AWS_REGION}
DB_SSL=require
NODE_ENV=production
ENV
cd /opt/app
bash install.sh
EOF
  )
  aviso "No se pudo escribir en Parameter Store (el laboratorio lo bloquea)."
  aviso "Usa el PLAN B: copia el contenido de ${PLAN_B} como User data de la plantilla."
  aviso "Contiene contraseñas: preséntalo como riesgo residual y borra el archivo al terminar."
fi

echo
log "Base de datos lista (tablas, permisos y ${DB_APP_USER})."
if [ -n "${CREADOS}" ]; then
  log "Usuarios de la app creados: ${CREADOS//$'\n'/, }"
  for u in "${GENERADAS[@]}"; do
    if grep -qx "${u}" <<<"${CREADOS}"; then
      [ "${u}" = admin ] && echo "    admin  (rol admin):    ${ADMIN_PASSWORD}"
      [ "${u}" = lector ] && echo "    lector (rol consulta): ${LECTOR_PASSWORD}"
    fi
  done
  [ "${#GENERADAS[@]}" -gt 0 ] && aviso "Guarda estas contraseñas ahora: no se vuelven a mostrar."
else
  log "Los usuarios admin y lector ya existían; se conservaron sus contraseñas."
  log "Para cambiar una: en un servidor de la app, cd /opt/app && sudo node scripts/crear-usuario.js admin admin"
fi
echo
log "Siguiente paso: crear la plantilla de lanzamiento y el Auto Scaling (Pasos 6 y 7 de la guía)."
