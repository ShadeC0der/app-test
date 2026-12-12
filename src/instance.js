'use strict';

// Lee el ID de la instancia EC2 y su zona desde el servicio de metadatos (IMDSv2).
// Se muestra en el pie de página para evidenciar qué servidor atendió cada solicitud
// (útil en la prueba de caída de un servidor detrás del balanceador).

const IMDS = 'http://169.254.169.254/latest';
let datos = { id: 'local', az: '' };

async function pedir(ruta, token) {
  const r = await fetch(`${IMDS}/${ruta}`, {
    headers: { 'X-aws-ec2-metadata-token': token },
    signal: AbortSignal.timeout(1000),
  });
  if (!r.ok) throw new Error(`IMDS ${r.status}`);
  return r.text();
}

async function cargar() {
  try {
    const t = await fetch(`${IMDS}/api/token`, {
      method: 'PUT',
      headers: { 'X-aws-ec2-metadata-token-ttl-seconds': '60' },
      signal: AbortSignal.timeout(1000),
    });
    if (!t.ok) throw new Error(`IMDS token ${t.status}`);
    const token = await t.text();
    const [id, az] = await Promise.all([
      pedir('meta-data/instance-id', token),
      pedir('meta-data/placement/availability-zone', token),
    ]);
    datos = { id, az };
  } catch {
    datos = { id: 'local', az: '' };
  }
  return datos;
}

module.exports = { cargar, info: () => datos };
