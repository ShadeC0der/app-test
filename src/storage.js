'use strict';

const fs = require('fs/promises');
const path = require('path');
const config = require('./config');

const TIPOS = {
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.txt': 'text/plain',
  '.csv': 'text/csv',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
};

const EXTENSIONES = Object.keys(TIPOS);

function tipoPorExtension(nombre) {
  return TIPOS[path.extname(nombre).toLowerCase()] || 'application/octet-stream';
}

function nombreDescarga(nombre) {
  // Evita caracteres que rompan la cabecera Content-Disposition.
  return nombre.replace(/["\\\r\n]/g, '_');
}

let s3 = null;
if (config.s3Bucket) {
  const { S3Client } = require('@aws-sdk/client-s3');
  // Sin claves en el código: el SDK toma credenciales temporales del rol del servidor (LabInstanceProfile).
  s3 = new S3Client({ region: config.region });
}

async function guardar(clave, contenido, nombreOriginal) {
  if (s3) {
    const { PutObjectCommand } = require('@aws-sdk/client-s3');
    await s3.send(new PutObjectCommand({
      Bucket: config.s3Bucket,
      Key: clave,
      Body: contenido,
      ContentType: tipoPorExtension(nombreOriginal),
      ServerSideEncryption: 'AES256',
    }));
    return;
  }
  const destino = path.join(config.carpetaLocal, clave);
  await fs.mkdir(path.dirname(destino), { recursive: true });
  await fs.writeFile(destino, contenido);
}

async function descarga(clave, nombreArchivo) {
  if (s3) {
    const { GetObjectCommand } = require('@aws-sdk/client-s3');
    const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
    const url = await getSignedUrl(s3, new GetObjectCommand({
      Bucket: config.s3Bucket,
      Key: clave,
      ResponseContentDisposition: `attachment; filename="${nombreDescarga(nombreArchivo)}"`,
    }), { expiresIn: 300 }); // la URL firmada vence en 5 minutos
    return { url };
  }
  return { ruta: path.join(config.carpetaLocal, clave) };
}

module.exports = {
  guardar,
  descarga,
  EXTENSIONES,
  modo: s3 ? `S3 (${config.s3Bucket})` : 'local (./uploads)',
};
