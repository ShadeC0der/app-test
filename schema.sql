-- Esquema de la app de gestión de documentos (EVA4 TI3062).
-- Ejecutar UNA vez como el usuario administrador de RDS (dbadmin), DESPUÉS de crear app_user:
--   psql "host=ENDPOINT_RDS port=5432 dbname=appdb user=dbadmin sslmode=require" -f schema.sql

BEGIN;

CREATE TABLE IF NOT EXISTS usuarios (
  id             serial PRIMARY KEY,
  username       varchar(50)  NOT NULL UNIQUE CHECK (username = lower(username)),
  password_hash  varchar(100) NOT NULL,
  rol            varchar(20)  NOT NULL CHECK (rol IN ('admin', 'consulta')),
  activo         boolean      NOT NULL DEFAULT true,
  creado_en      timestamptz  NOT NULL DEFAULT now(),
  ultimo_acceso  timestamptz
);

CREATE TABLE IF NOT EXISTS documentos (
  id               serial PRIMARY KEY,
  titulo           varchar(200)  NOT NULL,
  descripcion      varchar(2000) NOT NULL DEFAULT '',
  categoria        varchar(50)   NOT NULL,
  s3_key           varchar(300)  NOT NULL,
  nombre_archivo   varchar(200)  NOT NULL,
  tamano_bytes     bigint        NOT NULL,
  creado_por       integer       REFERENCES usuarios(id),
  creado_en        timestamptz   NOT NULL DEFAULT now(),
  actualizado_por  integer       REFERENCES usuarios(id),
  actualizado_en   timestamptz   NOT NULL DEFAULT now(),
  -- Borrado lógico: app_user no tiene permiso DELETE sobre esta tabla.
  eliminado        boolean       NOT NULL DEFAULT false,
  eliminado_en     timestamptz
);
CREATE INDEX IF NOT EXISTS idx_documentos_activos ON documentos (actualizado_en DESC) WHERE eliminado = false;

CREATE TABLE IF NOT EXISTS auditoria (
  id          bigserial PRIMARY KEY,
  fecha       timestamptz NOT NULL DEFAULT now(),
  usuario_id  integer,
  username    varchar(50),
  accion      varchar(40) NOT NULL,
  detalle     varchar(500) NOT NULL DEFAULT '',
  ip          varchar(64)
);
CREATE INDEX IF NOT EXISTS idx_auditoria_fecha ON auditoria (fecha DESC);

-- Tabla de sesiones (formato de connect-pg-simple): compartida por todos los servidores detrás del ALB.
CREATE TABLE IF NOT EXISTS sesiones (
  sid     varchar      NOT NULL COLLATE "default" PRIMARY KEY,
  sess    json         NOT NULL,
  expire  timestamp(6) NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sesiones_expire ON sesiones (expire);

-- Permisos de mínimo privilegio para el usuario de la app (NIST AC-6).
GRANT SELECT, INSERT, UPDATE ON usuarios, documentos TO app_user;
GRANT SELECT, INSERT ON auditoria TO app_user;
REVOKE UPDATE, DELETE, TRUNCATE ON auditoria FROM app_user;   -- registros inalterables (AU-9)
GRANT SELECT, INSERT, UPDATE, DELETE ON sesiones TO app_user; -- única tabla con DELETE: limpieza de sesiones vencidas
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO app_user;

COMMIT;
