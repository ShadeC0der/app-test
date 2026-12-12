'use strict';

const path = require('path');

const RAIZ = path.join(__dirname, '..');
require('dotenv').config({ path: path.join(RAIZ, '.env'), quiet: true });

function obligatorio(nombre) {
  const valor = process.env[nombre];
  if (!valor) {
    console.error(`[config] Falta la variable ${nombre}. Revisa el archivo .env o Parameter Store (/eva4/${nombre}).`);
    process.exit(1);
  }
  return valor;
}

const config = {
  raiz: RAIZ,
  puerto: Number(process.env.PORT || 3000),
  region: process.env.AWS_REGION || 'us-east-1',
  db: {
    host: obligatorio('DB_HOST'),
    port: Number(process.env.DB_PORT || 5432),
    database: obligatorio('DB_NAME'),
    user: obligatorio('DB_USER'),
    password: obligatorio('DB_PASSWORD'),
    // require = conexión cifrada obligatoria (RDS). disable = solo para desarrollo local.
    ssl: (process.env.DB_SSL || 'require').toLowerCase(),
    caPath: process.env.DB_SSL_CA || path.join(RAIZ, 'certs', 'rds-global-bundle.pem'),
  },
  // Si S3_BUCKET está vacío, los archivos se guardan en ./uploads (solo para desarrollo local).
  s3Bucket: process.env.S3_BUCKET || '',
  secretoSesion: obligatorio('SESSION_SECRET'),
  minutosSesion: Number(process.env.SESSION_MINUTES || 15),
  maxSubidaMb: Number(process.env.MAX_UPLOAD_MB || 10),
  carpetaLocal: path.join(RAIZ, 'uploads'),
};

if (config.secretoSesion.length < 32) {
  console.error('[config] SESSION_SECRET debe tener al menos 32 caracteres (usa: openssl rand -hex 32).');
  process.exit(1);
}

module.exports = config;
