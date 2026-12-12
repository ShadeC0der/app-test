'use strict';

const express = require('express');
const bcrypt = require('bcryptjs');
const { rateLimit } = require('express-rate-limit');
const { pool } = require('../db');
const { registrar } = require('../audit');
const { requiereLogin, verificarCsrf, nuevoTokenCsrf } = require('../auth');

const router = express.Router();

// Hash ficticio: se compara igual cuando el usuario no existe, para no revelar
// por el tiempo de respuesta qué usuarios existen.
const HASH_FICTICIO = bcrypt.hashSync('usuario-inexistente', 12);

// Bloqueo temporal tras 5 intentos fallidos en 15 minutos (NIST AC-7).
const limiteLogin = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  skipSuccessfulRequests: true,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  handler: async (req, res) => {
    await registrar(req, 'LOGIN_BLOQUEADO', 'Demasiados intentos fallidos');
    res.status(429).render('login', {
      titulo: 'Iniciar sesión',
      error: 'Demasiados intentos fallidos. Espera 15 minutos antes de volver a intentar.',
      aviso: null,
      username: '',
    });
  },
});

router.get('/login', (req, res) => {
  if (req.session.user) return res.redirect('/documentos');
  const aviso = req.query.expirada ? 'Tu sesión expiró o no has iniciado sesión.' : null;
  return res.render('login', { titulo: 'Iniciar sesión', error: null, aviso, username: '' });
});

router.post('/login', limiteLogin, async (req, res, next) => {
  try {
    const username = String(req.body.username || '').trim().toLowerCase().slice(0, 50);
    const password = String(req.body.password || '');

    const { rows } = await pool.query(
      'SELECT id, username, password_hash, rol FROM usuarios WHERE username = $1 AND activo = true',
      [username],
    );
    const usuario = rows[0];
    const valida = await bcrypt.compare(password, usuario ? usuario.password_hash : HASH_FICTICIO);

    if (!usuario || !valida) {
      await registrar(req, 'LOGIN_FALLIDO', `usuario=${username}`);
      return res.status(401).render('login', {
        titulo: 'Iniciar sesión',
        error: 'Usuario o contraseña incorrectos.',
        aviso: null,
        username,
      });
    }

    // Nueva sesión al autenticarse para evitar fijación de sesión.
    return req.session.regenerate(async (err) => {
      if (err) return next(err);
      req.session.user = { id: usuario.id, username: usuario.username, rol: usuario.rol };
      req.session.csrf = nuevoTokenCsrf();
      await pool.query('UPDATE usuarios SET ultimo_acceso = now() WHERE id = $1', [usuario.id]);
      await registrar(req, 'LOGIN_OK');
      return req.session.save((e) => (e ? next(e) : res.redirect('/documentos')));
    });
  } catch (err) {
    return next(err);
  }
});

router.post('/logout', requiereLogin, verificarCsrf, async (req, res, next) => {
  await registrar(req, 'LOGOUT');
  req.session.destroy((err) => {
    if (err) return next(err);
    res.clearCookie('eva4.sid');
    return res.redirect('/login');
  });
});

module.exports = router;
