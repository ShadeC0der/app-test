'use strict';

const { pool } = require('./db');

// Registro de auditoría de la aplicación (NIST AU-2 / AU-3 / AU-12).
// El usuario de la app solo puede insertar y leer esta tabla, no modificarla (AU-9).
async function registrar(req, accion, detalle = '') {
  const usuario = req.session && req.session.user;
  try {
    await pool.query(
      'INSERT INTO auditoria (usuario_id, username, accion, detalle, ip) VALUES ($1, $2, $3, $4, $5)',
      [usuario ? usuario.id : null, usuario ? usuario.username : (req.body && req.body.username) || null,
        accion, String(detalle).slice(0, 500), req.ip || null],
    );
  } catch (err) {
    console.error('[auditoria] No se pudo registrar el evento', accion, err.message);
  }
  console.log(`[auditoria] ${accion} usuario=${usuario ? usuario.username : '-'} ip=${req.ip} ${detalle}`);
}

module.exports = { registrar };
