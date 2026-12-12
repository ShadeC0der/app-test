'use strict';

const path = require('path');
const express = require('express');
const session = require('express-session');
const PgSession = require('connect-pg-simple')(session);
const helmet = require('helmet');

const config = require('./src/config');
const { pool } = require('./src/db');
const instancia = require('./src/instance');
const storage = require('./src/storage');
const { cargarLocals } = require('./src/auth');

const app = express();

// La app corre detrás del Application Load Balancer: confiar en un salto de proxy
// para obtener la IP real del cliente (X-Forwarded-For).
app.set('trust proxy', 1);
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.disable('x-powered-by');

// Cabeceras de seguridad (CSP, anti-clickjacking, no-sniff, etc.).
// upgrade-insecure-requests se desactiva porque el ALB del laboratorio publica en HTTP.
app.use(helmet({
  contentSecurityPolicy: { directives: { upgradeInsecureRequests: null } },
  hsts: false,
}));

// Health check del balanceador: liviano, sin sesión ni login.
app.get('/health', (req, res) => {
  res.status(200).json({ estado: 'ok', instancia: instancia.info().id });
});

app.use('/static', express.static(path.join(__dirname, 'public'), { maxAge: '1h' }));
app.use(express.urlencoded({ extended: false, limit: '100kb' }));

// Sesiones guardadas en PostgreSQL: cualquier servidor detrás del ALB puede atender
// al usuario, y la sesión sobrevive a la caída de un servidor.
app.use(session({
  store: new PgSession({
    pool,
    tableName: 'sesiones',
    createTableIfMissing: false,
    pruneSessionInterval: 15 * 60,
  }),
  name: 'eva4.sid',
  secret: config.secretoSesion,
  resave: false,
  saveUninitialized: false,
  rolling: true, // la expiración se cuenta desde la última actividad (NIST AC-12)
  cookie: {
    httpOnly: true,
    sameSite: 'lax',
    secure: 'auto', // se activa sola si el ALB pasa a HTTPS
    maxAge: config.minutosSesion * 60 * 1000,
  },
}));

app.use(cargarLocals);
app.use(require('./src/routes/auth'));
app.use(require('./src/routes/documentos'));
app.use(require('./src/routes/auditoria'));

app.get('/', (req, res) => res.redirect(req.session.user ? '/documentos' : '/login'));

app.use((req, res) => {
  res.status(404).render('error', { titulo: 'No encontrado', mensaje: 'La página que buscas no existe.' });
});

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  console.error('[error]', err);
  res.status(500).render('error', {
    titulo: 'Error interno',
    mensaje: 'Ocurrió un error inesperado. El incidente quedó registrado en los logs del servidor.',
  });
});

let servidor;
instancia.cargar().then((info) => {
  servidor = app.listen(config.puerto, () => {
    console.log(`[app] Escuchando en el puerto ${config.puerto} · instancia ${info.id} ${info.az} · almacenamiento ${storage.modo}`);
  });
});

function apagar(senal) {
  console.log(`[app] ${senal} recibido, cerrando...`);
  if (!servidor) process.exit(0);
  servidor.close(() => pool.end().finally(() => process.exit(0)));
  setTimeout(() => process.exit(0), 10000).unref();
}
process.on('SIGTERM', () => apagar('SIGTERM'));
process.on('SIGINT', () => apagar('SIGINT'));
