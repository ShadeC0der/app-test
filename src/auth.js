'use strict';

const crypto = require('crypto');
const instancia = require('./instance');
const { registrar } = require('./audit');

function formatearFecha(fecha) {
  if (!fecha) return '';
  return new Date(fecha).toLocaleString('es-CL', { timeZone: 'America/Santiago' });
}

function formatearTamano(bytes) {
  if (bytes == null) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

// Variables disponibles en todas las vistas.
function cargarLocals(req, res, next) {
  res.locals.usuario = (req.session && req.session.user) || null;
  res.locals.csrfToken = (req.session && req.session.csrf) || '';
  res.locals.instancia = instancia.info();
  res.locals.ruta = req.path;
  res.locals.fecha = formatearFecha;
  res.locals.tamano = formatearTamano;
  res.locals.flash = null;
  if (req.session && req.session.flash) {
    res.locals.flash = req.session.flash;
    delete req.session.flash;
  }
  next();
}

// Control de acceso: requiere sesión iniciada (NIST AC-3, AC-12).
function requiereLogin(req, res, next) {
  if (req.session && req.session.user) return next();
  return res.redirect('/login?expirada=1');
}

// Control de acceso basado en roles con mínimo privilegio (NIST AC-3, AC-6).
function requiereRol(rol) {
  return async (req, res, next) => {
    if (req.session.user.rol === rol) return next();
    await registrar(req, 'ACCESO_DENEGADO', `${req.method} ${req.originalUrl}`);
    return res.status(403).render('error', {
      titulo: 'Acceso denegado',
      mensaje: 'Tu rol no tiene permiso para realizar esta acción.',
    });
  };
}

function nuevoTokenCsrf() {
  return crypto.randomBytes(32).toString('hex');
}

function csrfValido(req) {
  const esperado = req.session && req.session.csrf;
  const recibido = req.body && req.body._csrf;
  if (!esperado || typeof recibido !== 'string' || recibido.length !== esperado.length) return false;
  return crypto.timingSafeEqual(Buffer.from(recibido), Buffer.from(esperado));
}

// Protección contra falsificación de solicitudes (CSRF) en formularios.
async function verificarCsrf(req, res, next) {
  if (csrfValido(req)) return next();
  await registrar(req, 'CSRF_INVALIDO', `${req.method} ${req.originalUrl}`);
  return res.status(403).render('error', {
    titulo: 'Solicitud rechazada',
    mensaje: 'El formulario expiró o no es válido. Vuelve a intentarlo.',
  });
}

module.exports = {
  cargarLocals, requiereLogin, requiereRol, verificarCsrf, csrfValido, nuevoTokenCsrf,
};
