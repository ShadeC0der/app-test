'use strict';

const express = require('express');
const multer = require('multer');
const path = require('path');
const crypto = require('crypto');
const { pool } = require('../db');
const storage = require('../storage');
const config = require('../config');
const { registrar } = require('../audit');
const {
  requiereLogin, requiereRol, verificarCsrf, csrfValido,
} = require('../auth');

const router = express.Router();

const CATEGORIAS = ['Contrato', 'Factura', 'Informe', 'Política', 'Procedimiento', 'Otro'];

const subida = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: config.maxSubidaMb * 1024 * 1024, files: 1, fields: 10 },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (!storage.EXTENSIONES.includes(ext)) return cb(new Error('TIPO_NO_PERMITIDO'));
    return cb(null, true);
  },
}).single('archivo');

function recibirArchivo(req, res) {
  return new Promise((resolve) => { subida(req, res, (err) => resolve(err || null)); });
}

function mensajeErrorSubida(err) {
  if (err.code === 'LIMIT_FILE_SIZE') return `El archivo supera el máximo de ${config.maxSubidaMb} MB.`;
  if (err.message === 'TIPO_NO_PERMITIDO') return `Tipo de archivo no permitido. Formatos aceptados: ${storage.EXTENSIONES.join(', ')}.`;
  return 'No se pudo procesar el archivo enviado.';
}

function validar(body) {
  const datos = {
    titulo: String(body.titulo || '').trim(),
    descripcion: String(body.descripcion || '').trim(),
    categoria: String(body.categoria || ''),
  };
  const errores = [];
  if (!datos.titulo || datos.titulo.length > 200) errores.push('El título es obligatorio (máximo 200 caracteres).');
  if (datos.descripcion.length > 2000) errores.push('La descripción admite como máximo 2000 caracteres.');
  if (!CATEGORIAS.includes(datos.categoria)) errores.push('Elige una categoría válida.');
  return { datos, errores };
}

function nombreSeguro(nombre) {
  const limpio = path.basename(nombre).replace(/[^\p{L}\p{N}._\- ]+/gu, '_').trim();
  return (limpio || 'archivo').slice(0, 150);
}

function claveNueva(nombreOriginal) {
  const ext = path.extname(nombreOriginal).toLowerCase();
  const mes = new Date().toISOString().slice(0, 7);
  return `documentos/${mes}/${crypto.randomUUID()}${ext}`;
}

function idValido(texto) {
  return /^[1-9][0-9]{0,9}$/.test(texto) ? Number(texto) : null;
}

async function buscarDocumento(id) {
  const { rows } = await pool.query(
    `SELECT d.*, c.username AS creado_por_nombre, a.username AS actualizado_por_nombre
       FROM documentos d
       LEFT JOIN usuarios c ON c.id = d.creado_por
       LEFT JOIN usuarios a ON a.id = d.actualizado_por
      WHERE d.id = $1 AND d.eliminado = false`,
    [id],
  );
  return rows[0] || null;
}

function noEncontrado(res) {
  return res.status(404).render('error', { titulo: 'No encontrado', mensaje: 'El documento no existe o fue eliminado.' });
}

function renderFormulario(res, estado, opciones) {
  return res.status(estado).render('documentos/formulario', {
    categorias: CATEGORIAS,
    extensiones: storage.EXTENSIONES,
    maxMb: config.maxSubidaMb,
    errores: [],
    ...opciones,
  });
}

// Listado y búsqueda (todos los roles).
router.get('/documentos', requiereLogin, async (req, res, next) => {
  try {
    const q = String(req.query.q || '').trim().slice(0, 100);
    const params = [];
    let filtro = '';
    if (q) {
      params.push(`%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`);
      filtro = 'AND (d.titulo ILIKE $1 OR d.descripcion ILIKE $1 OR d.categoria ILIKE $1 OR d.nombre_archivo ILIKE $1)';
    }
    const { rows } = await pool.query(
      `SELECT d.id, d.titulo, d.categoria, d.nombre_archivo, d.tamano_bytes, d.actualizado_en,
              u.username AS creado_por_nombre
         FROM documentos d LEFT JOIN usuarios u ON u.id = d.creado_por
        WHERE d.eliminado = false ${filtro}
        ORDER BY d.actualizado_en DESC
        LIMIT 200`,
      params,
    );
    return res.render('documentos/lista', { titulo: 'Documentos', documentos: rows, q });
  } catch (err) {
    return next(err);
  }
});

// Formulario de nuevo documento (solo admin).
router.get('/documentos/nuevo', requiereLogin, requiereRol('admin'), (req, res) => renderFormulario(res, 200, {
  titulo: 'Nuevo documento', doc: { titulo: '', descripcion: '', categoria: '' }, accion: '/documentos', nuevo: true,
}));

// Crear documento (solo admin).
router.post('/documentos', requiereLogin, requiereRol('admin'), async (req, res, next) => {
  try {
    const errSubida = await recibirArchivo(req, res);
    if (!csrfValido(req)) return verificarCsrf(req, res, next);
    const { datos, errores } = validar(req.body || {});
    if (errSubida) errores.push(mensajeErrorSubida(errSubida));
    else if (!req.file) errores.push('Debes adjuntar un archivo.');
    if (errores.length) {
      return renderFormulario(res, 400, {
        titulo: 'Nuevo documento', doc: datos, accion: '/documentos', nuevo: true, errores,
      });
    }

    const nombre = nombreSeguro(req.file.originalname);
    const clave = claveNueva(nombre);
    await storage.guardar(clave, req.file.buffer, nombre);
    const { rows } = await pool.query(
      `INSERT INTO documentos (titulo, descripcion, categoria, s3_key, nombre_archivo, tamano_bytes, creado_por, actualizado_por)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $7) RETURNING id`,
      [datos.titulo, datos.descripcion, datos.categoria, clave, nombre, req.file.size, req.session.user.id],
    );
    await registrar(req, 'DOC_CREADO', `id=${rows[0].id} titulo="${datos.titulo}"`);
    req.session.flash = { tipo: 'ok', texto: 'Documento registrado correctamente.' };
    return res.redirect(`/documentos/${rows[0].id}`);
  } catch (err) {
    return next(err);
  }
});

// Detalle (todos los roles).
router.get('/documentos/:id', requiereLogin, async (req, res, next) => {
  try {
    const id = idValido(req.params.id);
    const doc = id && await buscarDocumento(id);
    if (!doc) return noEncontrado(res);
    return res.render('documentos/detalle', { titulo: doc.titulo, doc });
  } catch (err) {
    return next(err);
  }
});

// Descarga mediante URL firmada temporal (todos los roles).
router.get('/documentos/:id/descargar', requiereLogin, async (req, res, next) => {
  try {
    const id = idValido(req.params.id);
    const doc = id && await buscarDocumento(id);
    if (!doc) return noEncontrado(res);
    await registrar(req, 'DOC_DESCARGADO', `id=${doc.id}`);
    const destino = await storage.descarga(doc.s3_key, doc.nombre_archivo);
    if (destino.url) return res.redirect(destino.url);
    return res.download(destino.ruta, doc.nombre_archivo);
  } catch (err) {
    return next(err);
  }
});

// Formulario de edición (solo admin).
router.get('/documentos/:id/editar', requiereLogin, requiereRol('admin'), async (req, res, next) => {
  try {
    const id = idValido(req.params.id);
    const doc = id && await buscarDocumento(id);
    if (!doc) return noEncontrado(res);
    return renderFormulario(res, 200, {
      titulo: 'Editar documento', doc, accion: `/documentos/${doc.id}`, nuevo: false,
    });
  } catch (err) {
    return next(err);
  }
});

// Guardar edición (solo admin). El archivo es opcional: si se adjunta, reemplaza al anterior.
router.post('/documentos/:id', requiereLogin, requiereRol('admin'), async (req, res, next) => {
  try {
    const id = idValido(req.params.id);
    const actual = id && await buscarDocumento(id);
    if (!actual) return noEncontrado(res);

    const errSubida = await recibirArchivo(req, res);
    if (!csrfValido(req)) return verificarCsrf(req, res, next);
    const { datos, errores } = validar(req.body || {});
    if (errSubida) errores.push(mensajeErrorSubida(errSubida));
    if (errores.length) {
      return renderFormulario(res, 400, {
        titulo: 'Editar documento', doc: { ...actual, ...datos }, accion: `/documentos/${id}`, nuevo: false, errores,
      });
    }

    let { s3_key: clave, nombre_archivo: nombre, tamano_bytes: tamano } = actual;
    if (req.file) {
      nombre = nombreSeguro(req.file.originalname);
      clave = claveNueva(nombre);
      tamano = req.file.size;
      await storage.guardar(clave, req.file.buffer, nombre);
    }
    await pool.query(
      `UPDATE documentos
          SET titulo = $1, descripcion = $2, categoria = $3, s3_key = $4, nombre_archivo = $5,
              tamano_bytes = $6, actualizado_por = $7, actualizado_en = now()
        WHERE id = $8 AND eliminado = false`,
      [datos.titulo, datos.descripcion, datos.categoria, clave, nombre, tamano, req.session.user.id, id],
    );
    await registrar(req, 'DOC_EDITADO', `id=${id}${req.file ? ' (archivo reemplazado)' : ''}`);
    req.session.flash = { tipo: 'ok', texto: 'Cambios guardados.' };
    return res.redirect(`/documentos/${id}`);
  } catch (err) {
    return next(err);
  }
});

// Eliminación lógica (solo admin): el registro y el archivo se conservan para auditoría.
router.post('/documentos/:id/eliminar', requiereLogin, requiereRol('admin'), verificarCsrf, async (req, res, next) => {
  try {
    const id = idValido(req.params.id);
    const doc = id && await buscarDocumento(id);
    if (!doc) return noEncontrado(res);
    if (req.body.confirmar !== 'si') {
      req.session.flash = { tipo: 'error', texto: 'Marca la casilla de confirmación para eliminar el documento.' };
      return res.redirect(`/documentos/${id}`);
    }
    await pool.query(
      `UPDATE documentos SET eliminado = true, eliminado_en = now(), actualizado_por = $1, actualizado_en = now()
        WHERE id = $2`,
      [req.session.user.id, id],
    );
    await registrar(req, 'DOC_ELIMINADO', `id=${id} titulo="${doc.titulo}"`);
    req.session.flash = { tipo: 'ok', texto: 'Documento eliminado.' };
    return res.redirect('/documentos');
  } catch (err) {
    return next(err);
  }
});

module.exports = router;
