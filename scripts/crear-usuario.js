#!/usr/bin/env node
'use strict';

// Crea un usuario de la app o cambia la contraseña de uno existente.
// Uso (en un servidor de la app):
//   cd /opt/app && sudo /usr/local/bin/node scripts/crear-usuario.js <usuario> <admin|consulta>
// La contraseña se pide por teclado (no queda en el historial). También se puede pasar
// en la variable de entorno NUEVA_CLAVE para usos automatizados.

const readline = require('readline');
const bcrypt = require('bcryptjs');
const { pool } = require('../src/db');

const ROLES = ['admin', 'consulta'];

function preguntarOculto(texto) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl.stdoutMuted = false;
    rl._writeToOutput = function escribir(s) {
      if (rl.stdoutMuted && s !== '\r\n' && s !== '\n') return;
      rl.output.write(s);
    };
    rl.question(texto, (respuesta) => { rl.close(); process.stdout.write('\n'); resolve(respuesta); });
    rl.stdoutMuted = true;
  });
}

async function main() {
  const [usuarioArg, rol] = process.argv.slice(2);
  const username = String(usuarioArg || '').trim().toLowerCase();
  if (!/^[a-z0-9._-]{3,50}$/.test(username) || !ROLES.includes(rol)) {
    console.error('Uso: node scripts/crear-usuario.js <usuario> <admin|consulta>');
    console.error('El usuario debe tener entre 3 y 50 caracteres: letras minúsculas, números, punto, guion o guion bajo.');
    process.exit(1);
  }

  let clave = process.env.NUEVA_CLAVE;
  if (!clave) {
    clave = await preguntarOculto(`Contraseña para ${username}: `);
    const repetida = await preguntarOculto('Repite la contraseña: ');
    if (clave !== repetida) {
      console.error('Las contraseñas no coinciden.');
      process.exit(1);
    }
  }
  if (clave.length < 10) {
    console.error('La contraseña debe tener al menos 10 caracteres.');
    process.exit(1);
  }

  const hash = await bcrypt.hash(clave, 12);
  const { rows } = await pool.query(
    `INSERT INTO usuarios (username, password_hash, rol) VALUES ($1, $2, $3)
     ON CONFLICT (username) DO UPDATE SET password_hash = EXCLUDED.password_hash, rol = EXCLUDED.rol, activo = true
     RETURNING id, (xmax = 0) AS creado`,
    [username, hash, rol],
  );
  console.log(`${rows[0].creado ? 'Usuario creado' : 'Usuario actualizado'}: ${username} (rol ${rol}, id ${rows[0].id})`);
  await pool.end();
}

main().catch(async (err) => {
  console.error('Error:', err.message);
  await pool.end().catch(() => {});
  process.exit(1);
});
