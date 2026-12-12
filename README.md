# Gestión de Documentos · EVA4 TI3062

Aplicación web para registrar, consultar y descargar documentos de una organización (escenario D). Está hecha para desplegarse en AWS detrás de un balanceador de carga, con la base de datos en RDS PostgreSQL y los archivos en S3.

**Stack:** Node.js 22 · Express 5 · EJS · PostgreSQL · Amazon S3

## Qué hace

| Rol | Puede |
| --- | --- |
| `admin` | Registrar documentos con su archivo, editarlos, reemplazar el archivo, eliminarlos (borrado lógico) y revisar el registro de auditoría |
| `consulta` | Buscar, ver el detalle y descargar documentos |

El pie de cada página muestra qué servidor EC2 atendió la solicitud y en qué zona. Así se ve en vivo cómo el balanceador reparte el tráfico y cómo la app sigue funcionando si un servidor cae.

## Arquitectura

```
Usuario ──HTTP 80──> ALB ──3000──> EC2 (Auto Scaling, 2 zonas) ──5432 + SSL──> RDS PostgreSQL (privada)
                                        │
                                        ├── S3 (archivos, mediante el rol IAM del servidor)
                                        └── Parameter Store (/eva4/*: configuración y contraseñas cifradas)
```

## Controles de seguridad implementados

| Control | Cómo se implementa | NIST SP 800-53 |
| --- | --- | --- |
| Autenticación | Usuario y contraseña con hash bcrypt (costo 12). Mensaje de error genérico | IA-2, IA-5 |
| Bloqueo por intentos fallidos | Máximo 5 intentos fallidos cada 15 minutos por IP | AC-7 |
| Control de acceso por roles | Rutas protegidas por rol (`admin` / `consulta`); respuesta 403 y registro del intento | AC-3, AC-6 |
| Expiración de sesión | La sesión vence tras 15 minutos sin actividad; cookie `HttpOnly` y `SameSite=Lax`; nueva sesión al iniciar sesión | AC-12, SC-23 |
| Protección CSRF | Token por sesión en todos los formularios que modifican datos | SC-23, SI-10 |
| Validación de entradas | Consultas parametrizadas (sin inyección SQL), salida escapada (sin XSS), tipos y tamaño de archivo restringidos | SI-10 |
| Cabeceras de seguridad | Helmet: Content-Security-Policy, X-Frame-Options, nosniff, Referrer-Policy | SC-18, SC-7 |
| Cifrado en tránsito a la BD | `sslmode=require` y verificación del certificado de Amazon RDS | SC-8, SC-13 |
| Archivos privados | S3 sin acceso público; descargas con URL firmada que vence en 5 minutos; cifrado SSE-S3 | AC-3, SC-28 |
| Sin claves en el código | Credenciales de AWS desde el rol del servidor; contraseñas desde Parameter Store | IA-5, SC-12 |
| Mínimo privilegio en la BD | `app_user` sin `DELETE` ni DDL; la tabla de auditoría solo admite `INSERT` y `SELECT` | AC-6, AU-9 |
| Auditoría | Inicios de sesión, accesos denegados, creación, edición, eliminación y descarga de documentos | AU-2, AU-3, AU-12 |
| Servicio endurecido | Corre con un usuario de sistema sin login; systemd con `ProtectSystem=strict` y `NoNewPrivileges` | CM-7, AC-6 |
| Alta disponibilidad | Sesiones guardadas en PostgreSQL: cualquier servidor atiende al usuario, aunque otro caiga | CP-10 |

## Despliegue en AWS (3 pasos)

Requisitos previos: la red, los grupos de seguridad, el bucket S3 y la base de datos RDS (`eva4-db`, base `appdb`, usuario `dbadmin`) ya creados según la guía del grupo (Pasos 1 a 4), y el servidor de prueba `eva4-prueba` en la VPC, con `LabInstanceProfile`.

### 1. Preparar base de datos y configuración (una sola vez)

En `eva4-prueba` (por SSH o Session Manager):

```bash
sudo dnf install -y git
git clone https://github.com/ShadeC0der/app-test.git
bash app-test/scripts/preparar-aws.sh
```

El script detecta solo el endpoint de `eva4-db` y el bucket `eva4-documentos-*`, y **solo pide la contraseña de `dbadmin`**. Luego:

- crea `app_user` con una contraseña aleatoria y privilegios mínimos;
- carga `schema.sql` (tablas y permisos);
- crea los usuarios de la app `admin` (rol admin) y `lector` (rol consulta) con contraseñas aleatorias, **que muestra una sola vez**;
- guarda todo en Parameter Store: `/eva4/DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_PASSWORD` (SecureString), `S3_BUCKET`, `SESSION_SECRET` (SecureString).

Se puede repetir sin romper nada: reutiliza las contraseñas que ya estén en Parameter Store y no cambia las de los usuarios que ya existen. Si el laboratorio bloquea Parameter Store, genera `~/eva4-user-data-plan-b.sh` para usarlo como User data (plan B).

Para elegir las contraseñas de los usuarios de la app en vez de generarlas: `ADMIN_PASSWORD='...' LECTOR_PASSWORD='...' bash app-test/scripts/preparar-aws.sh` (mínimo 10 caracteres).

### 2. User data de la plantilla de lanzamiento

Amazon Linux 2023, perfil `LabInstanceProfile`, IMDSv2 obligatorio:

```bash
#!/bin/bash
set -euxo pipefail
dnf install -y git
git clone https://github.com/ShadeC0der/app-test.git /opt/app
cd /opt/app
bash install.sh
```

`install.sh` instala Node.js 22 (verificando su checksum), las dependencias y el certificado de RDS; genera `.env` desde Parameter Store (si `.env` ya existe, lo respeta); crea el servicio `eva4-app`; comprueba que `/health` responda y al final ejecuta el diagnóstico de base de datos y S3.

### 3. Comprobar

En el servidor: `sudo tail -40 /var/log/cloud-init-output.log`. Debe terminar con:

```
[install] App funcionando: {"estado":"ok",...}
  OK    Conexión a PostgreSQL ... como app_user (SSL: require)
  OK    Tablas usuarios, documentos, auditoria y sesiones
  OK    Usuarios de la app: 1 admin, 1 consulta
  OK    Acceso al bucket S3 eva4-documentos-...
Resultado: todo bien.
```

Después, con el balanceador y el Auto Scaling creados, abre `http://DNS_DEL_ALB` y entra con `admin` o `lector`.

Si algo falla, `cd /opt/app && sudo node scripts/diagnostico.js` indica la causa probable.

### Gestionar usuarios de la app

En cualquier servidor de la app (crea el usuario o cambia su contraseña y rol):

```bash
cd /opt/app
sudo node scripts/crear-usuario.js admin admin
sudo node scripts/crear-usuario.js lector consulta
```

### Operación en el servidor

| Tarea | Comando |
| --- | --- |
| Ver estado | `systemctl status eva4-app` |
| Ver logs | `journalctl -u eva4-app -f` |
| Reiniciar | `sudo systemctl restart eva4-app` |
| Actualizar desde GitHub | `sudo bash /opt/app/actualizar.sh` |
| Revisar la instalación | `sudo tail -100 /var/log/cloud-init-output.log` |
| Diagnóstico (BD y S3) | `cd /opt/app && sudo node scripts/diagnostico.js` |

## Contrato con la infraestructura

| Tema | Valor |
| --- | --- |
| Puerto | `3000` |
| Health check | `GET /health` → `200` sin login |
| Configuración | Parameter Store `/eva4/*`, región `us-east-1` |
| Base de datos | PostgreSQL, `sslmode=require`, usuario `app_user` |
| Archivos | S3 mediante el rol IAM del servidor |

## Desarrollo local

Requiere Node.js 20 o superior y PostgreSQL.

```bash
cp .env.example .env        # completar DB_PASSWORD y SESSION_SECRET (openssl rand -hex 32)
npm install
psql ... -f schema.sql      # como dueño de la base, después de crear app_user
node scripts/crear-usuario.js admin admin
npm start                   # http://localhost:3000
```

Con `S3_BUCKET` vacío, los archivos se guardan en `./uploads`. Con `DB_SSL=disable` se conecta sin cifrado (solo local).

## Estructura

```
server.js              Arranque, cabeceras de seguridad, sesiones y rutas
src/config.js          Variables de entorno (.env)
src/db.js              Conexión a PostgreSQL con SSL
src/storage.js         S3 (o carpeta local en desarrollo)
src/auth.js            Sesión, roles, CSRF y utilidades de vistas
src/audit.js           Registro de auditoría
src/instance.js        ID y zona de la instancia EC2 (IMDSv2)
src/routes/            Login, documentos y auditoría
views/                 Plantillas EJS
public/estilos.css     Estilos
scripts/crear-usuario.js     Crear usuarios o cambiar su contraseña
scripts/preparar-aws.sh      Preparación inicial de RDS y Parameter Store (una vez)
scripts/diagnostico.js       Revisión de configuración, BD y S3
schema.sql             Tablas y permisos de mínimo privilegio
install.sh             Instalación en Amazon Linux 2023
actualizar.sh          Actualización desde GitHub
```
