#!/usr/bin/env node
'use strict';

// Revisa que el servidor tenga todo lo que la app necesita: configuración, base de datos y S3.
// Uso (en un servidor de la app): cd /opt/app && sudo node scripts/diagnostico.js
// install.sh lo ejecuta al final; si algo falla, aquí aparece la causa probable.
// Termina con código 1 si alguna revisión falla.

const config = require('../src/config');
const { pool } = require('../src/db');

let fallas = 0;
const ok = (msg) => console.log(`  OK    ${msg}`);
const mal = (msg, ayuda) => {
  fallas += 1;
  console.log(`  FALLA ${msg}`);
  if (ayuda) console.log(`        → ${ayuda}`);
};

async function revisarBd() {
  try {
    const { rows } = await pool.query('SELECT current_user AS usuario, version() AS version');
    ok(`Conexión a PostgreSQL ${config.db.host} como ${rows[0].usuario} (SSL: ${config.db.ssl})`);
  } catch (err) {
    mal(`No conecta a la base de datos ${config.db.host}: ${err.message}`,
      'Revisa /eva4/DB_HOST y DB_PASSWORD, que eva4-db esté Available y que eva4-sg-db acepte 5432 desde eva4-sg-app.');
    return;
  }
  try {
    const { rows } = await pool.query(
      `SELECT count(*)::int AS tablas FROM information_schema.tables
       WHERE table_schema = 'public' AND table_name IN ('usuarios','documentos','auditoria','sesiones')`,
    );
    if (rows[0].tablas === 4) ok('Tablas usuarios, documentos, auditoria y sesiones');
    else mal(`Faltan tablas (hay ${rows[0].tablas} de 4)`, 'Ejecuta scripts/preparar-aws.sh (o schema.sql como dbadmin).');
  } catch (err) {
    mal(`No se pudieron revisar las tablas: ${err.message}`);
  }
  try {
    const { rows } = await pool.query('SELECT rol, count(*)::int AS n FROM usuarios WHERE activo GROUP BY rol');
    const admins = rows.find((r) => r.rol === 'admin');
    if (admins) ok(`Usuarios de la app: ${rows.map((r) => `${r.n} ${r.rol}`).join(', ')}`);
    else mal('No hay ningún usuario admin', 'cd /opt/app && sudo node scripts/crear-usuario.js admin admin');
  } catch (err) {
    mal(`No se pudo leer la tabla usuarios: ${err.message}`, 'Ejecuta scripts/preparar-aws.sh para cargar tablas y permisos.');
  }
}

async function revisarS3() {
  if (!config.s3Bucket) {
    console.log('  INFO  S3_BUCKET vacío: los archivos se guardan en ./uploads (solo para pruebas locales)');
    return;
  }
  try {
    const { S3Client, HeadBucketCommand } = require('@aws-sdk/client-s3');
    const s3 = new S3Client({ region: config.region });
    await s3.send(new HeadBucketCommand({ Bucket: config.s3Bucket }));
    ok(`Acceso al bucket S3 ${config.s3Bucket}`);
  } catch (err) {
    mal(`No se puede acceder al bucket ${config.s3Bucket}: ${err.name} ${err.message || ''}`.trim(),
      'Revisa /eva4/S3_BUCKET y que la instancia tenga el perfil LabInstanceProfile.');
  }
}

(async () => {
  console.log('Diagnóstico de la app');
  ok(`Configuración cargada (.env), puerto ${config.puerto}, región ${config.region}`);
  await revisarBd();
  await revisarS3();
  await pool.end().catch(() => {});
  console.log(fallas ? `Resultado: ${fallas} falla(s).` : 'Resultado: todo bien.');
  process.exit(fallas ? 1 : 0);
})();
