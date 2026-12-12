'use strict';

const express = require('express');
const { pool } = require('../db');
const { requiereLogin, requiereRol } = require('../auth');

const router = express.Router();

const ACCIONES = [
  'LOGIN_OK', 'LOGIN_FALLIDO', 'LOGIN_BLOQUEADO', 'LOGOUT', 'ACCESO_DENEGADO', 'CSRF_INVALIDO',
  'DOC_CREADO', 'DOC_EDITADO', 'DOC_ELIMINADO', 'DOC_DESCARGADO',
];

// Revisión de registros de auditoría (solo admin; NIST AU-6).
router.get('/auditoria', requiereLogin, requiereRol('admin'), async (req, res, next) => {
  try {
    const accion = ACCIONES.includes(req.query.accion) ? req.query.accion : '';
    const { rows } = await pool.query(
      `SELECT fecha, username, accion, detalle, ip FROM auditoria
        ${accion ? 'WHERE accion = $1' : ''}
        ORDER BY fecha DESC LIMIT 300`,
      accion ? [accion] : [],
    );
    return res.render('auditoria', {
      titulo: 'Auditoría', eventos: rows, acciones: ACCIONES, accion,
    });
  } catch (err) {
    return next(err);
  }
});

module.exports = router;
