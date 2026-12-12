'use strict';

const fs = require('fs');
const { Pool } = require('pg');
const config = require('./config');

function configuracionSsl() {
  if (config.db.ssl === 'disable') {
    console.warn('[db] SSL desactivado (DB_SSL=disable). Usar solo en desarrollo local.');
    return false;
  }
  if (fs.existsSync(config.db.caPath)) {
    // Cifrado + verificación del certificado del servidor con la CA de Amazon RDS.
    return { ca: fs.readFileSync(config.db.caPath, 'utf8'), rejectUnauthorized: true };
  }
  console.warn(`[db] No se encontró ${config.db.caPath}: la conexión va cifrada, pero sin verificar el certificado de RDS.`);
  return { rejectUnauthorized: false };
}

const pool = new Pool({
  host: config.db.host,
  port: config.db.port,
  database: config.db.database,
  user: config.db.user,
  password: config.db.password,
  ssl: configuracionSsl(),
  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000,
});

pool.on('error', (err) => {
  console.error('[db] Error en una conexión inactiva:', err.message);
});

module.exports = { pool };
