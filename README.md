# Sesión privada compartida de mensajería — MVP local

MVP para compartir **un único perfil persistente de Chromium** que ejecuta WhatsApp Web y Telegram Web desde una VPS. Los operadores entran al panel desde su navegador; nunca reciben SSH ni acceso directo a VNC. El navegador remoto es el que se comunica con ambos servicios, por lo que la IP que observan es la de la VPS.

> Estado: base local ejecutable. No contiene credenciales, dominio, sesiones de WhatsApp/Telegram ni servicios publicados.

## Arquitectura

```mermaid
flowchart LR
  U[Admin u Operador\nNavegador propio] -->|HTTPS / WSS| C[Caddy]
  C --> P[Portal Node.js\nautenticación + roles]
  P <--> D[(PostgreSQL\nusuarios, sesiones, auditoría)]
  P -->|WebSocket RFB filtrado\nsolo un controlador| X[Chromium en escritorio virtual]
  P -->|API interna autenticada\nselección de aplicación| X
  X -->|dos ventanas app-mode\nun perfil persistente| W[WhatsApp Web / Telegram Web]
  P --> M[(Biblioteca de imágenes)]
  M -->|solo lectura| X
```

La única conexión publicada por Compose es Caddy. PostgreSQL, el puerto VNC `5901` y el controlador de ventanas `6081` están en redes Docker internas y no tienen `ports:`. El contenedor de escritorio tiene además una red de egreso sin puertos publicados para que WhatsApp y Telegram alcancen Internet. El portal termina la autenticación y traduce WebSocket a VNC; cuando un usuario no posee el bloqueo, descarta los eventos RFB de teclado, puntero y portapapeles antes de que alcancen Chromium. El modo de solo vista no depende solamente de ocultar botones en el navegador.

El panel usa una interfaz tipo Ferdium: WhatsApp y Telegram aparecen como servicios en una barra lateral, pero ambos son ventanas `app-mode` del mismo proceso y perfil persistente de Chromium. Cambiar de servicio solo activa la ventana correspondiente; no crea otra sesión ni expone pestañas, barra de direcciones o escritorio al usuario.

## Roles incluidos

| Capacidad | Admin | Operador |
| --- | --- | --- |
| Ver y controlar Chromium | Sí | Sí, de a una persona a la vez |
| Solicitar / soltar control | Sí | Sí |
| Forzar la toma de control | Sí | No |
| Subir y usar imágenes | Sí | Sí |
| Eliminar imágenes | Sí | No |
| Crear, activar o desactivar usuarios | Sí | No |
| Consultar auditoría | Sí | No |
| Reautenticar WhatsApp/Telegram con QR | Sí, desde Chromium | Puede hacerlo técnicamente si obtiene control |

La última fila es una consecuencia inevitable de compartir un navegador real. No existe una forma segura de convertir WhatsApp Web o Telegram Web en “solo enviar” desde esta arquitectura. Para ese permiso estricto será necesario pasar a WhatsApp Cloud API/Telegram Bot API o a una interfaz propia con APIs oficiales.

## Estructura

```text
.
├── app/                    # Portal, API, sesión, auditoría y pasarela VNC
│   ├── public/             # Login, panel y cliente noVNC integrado
│   └── src/
├── desktop/                # Openbox, Chromium app-mode y controlador interno de ventanas
├── scripts/backup.sh       # Backups cifrados mediante restic (para VPS)
├── Caddyfile               # HTTPS/proxy inverso
├── docker-compose.yml      # Desarrollo local
├── docker-compose.vps.yml  # Puertos 80/443 para VPS
└── .env.example            # Variables documentadas, sin secretos
```

## Ejecutarlo localmente

Requisitos: Docker Desktop con Docker Compose v2 y al menos 6 GB de RAM asignada a Docker. La primera compilación descarga las imágenes y el paquete de Chromium.

1. Copiá el ejemplo de configuración:

   ```powershell
   Copy-Item .env.example .env
   ```

2. Editá `.env` y reemplazá, como mínimo, `POSTGRES_PASSWORD`, `JWT_SECRET`, `SEED_ADMIN_PASSWORD` y `SEED_OPERATOR_PASSWORD` con valores fuertes. `JWT_SECRET` debe tener 32 caracteres o más. No guardes ese archivo en Git.

3. Levantá el conjunto:

   ```powershell
   docker compose up --build -d
   docker compose ps
   ```

4. Abrí `http://localhost:8080`, iniciá sesión con los usuarios configurados y elegí **Tomar control**. Usá los accesos **WhatsApp** y **Telegram** de la barra de servicios para cambiar entre sus ventanas sin pestañas visibles. Para autenticar cada servicio, el admin escanea su QR o usa su método de acceso dentro de la vista remota.

5. Probá la biblioteca: subí una imagen desde el panel. En el selector de adjunto de WhatsApp/Telegram, dentro del Chromium remoto, elegí la ruta que aparece junto a esa imagen, por ejemplo `/shared/images/3ee…​.png`.

Verificación rápida:

```powershell
docker compose ps
docker compose logs --tail=100 portal desktop
Invoke-WebRequest http://localhost:8080/health
```

Los cuatro servicios deben figurar como `healthy`. Para detenerlos sin perder el perfil ni las sesiones: `docker compose down`. **No** agregues `-v` salvo que quieras borrar deliberadamente base de datos, perfil Chromium e imágenes.

## Pruebas automáticas

Las pruebas unitarias no necesitan que Docker esté iniciado:

```powershell
npm --prefix app test
```

La suite de integración requiere el conjunto local activo y usa las cuentas definidas en el `.env` ignorado por Git:

```powershell
npm --prefix app run test:integration
```

La suite comprueba salud, autenticación, roles, control exclusivo, toma forzada por el admin, selección de WhatsApp/Telegram y permisos de la biblioteca. Crea una imagen PNG mínima, la elimina al terminar, restaura la aplicación que estaba visible, libera el control y cierra sus sesiones. Solo quedan los registros de auditoría esperables de la prueba. Si las credenciales bootstrap fueron cambiadas, definí `TEST_ADMIN_USERNAME`, `TEST_ADMIN_PASSWORD`, `TEST_OPERATOR_USERNAME` y `TEST_OPERATOR_PASSWORD` en el `.env`; para un admin con MFA también podés definir `TEST_ADMIN_TOTP_SECRET`.

## Seguridad implementada en el MVP

- Contraseñas con bcrypt (coste 12), cookies HTTP-only `SameSite=Strict`, JWT firmado con registro de sesión en PostgreSQL y vencimiento configurable (8 h por defecto).
- Protección de origen en acciones de escritura, cabeceras restrictivas y rate limit básico de inicio de sesión por IP/usuario.
- Roles verificados del lado del servidor, no solo en la UI.
- TOTP RFC 6238 opcional para el admin bootstrap mediante `BOOTSTRAP_ADMIN_TOTP_SECRET`; si se configura, el código MFA se exige en el login. El panel de creación admite un secreto TOTP ya aprovisionado para una cuenta nueva. El siguiente incremento recomendable es un flujo de enrolamiento con QR y recuperación.
- Auditoría de inicios de sesión, accesos al escritorio, tomas/liberaciones de control, cambios de usuarios y cambios de biblioteca. Las IP se almacenan como hash con clave, no en texto plano.
- La biblioteca se monta en el escritorio como `:ro`. Chromium puede leer archivos seleccionados, pero no puede alterar el volumen de medios directamente.
- VNC usa `SecurityTypes None` **únicamente dentro de la red Docker interna**. Nunca expongas el puerto 5901, ni publiques el contenedor `desktop`.
- El controlador de ventanas escucha en `6081` solo dentro de Docker, exige un token compartido con el portal y permite activar exclusivamente WhatsApp o Telegram. No publiques ese puerto.
- Chromium se ejecuta con `--no-sandbox` porque su sandbox de namespaces no funciona dentro del contenedor Docker sin concederle capacidades amplias como `SYS_ADMIN`. El contenedor sigue sin privilegios y aislado por Docker, pero antes de producción conviene evaluar un perfil seccomp específico o una imagen de navegador endurecida que permita volver a activar el sandbox interno de Chromium.

## Despliegue posterior en Ubuntu 24.04

1. Creá una VPS con 4 vCPU, 8 GB RAM y 60–80 GB SSD; instalá Docker Engine y el plugin Compose desde el repositorio oficial de Docker.
2. Cloná el repositorio privado en la VPS, creá un `.env` privado (`chmod 600 .env`) y definí:

   ```dotenv
   DOMAIN=panel.tudominio.com
   COOKIE_SECURE=true
   JWT_SECRET=<valor aleatorio de 32+ caracteres>
   POSTGRES_PASSWORD=<valor aleatorio largo>
   ```

   Conservá el resto de los valores requeridos del ejemplo, reemplazando también las contraseñas bootstrap. No reutilices las claves de desarrollo.

3. En el DNS del dominio, apuntá un registro `A` de `panel.tudominio.com` a la IP fija de la VPS. Abrí solo 80/TCP y 443/TCP en el firewall. Caddy obtiene y renueva el certificado HTTPS automáticamente cuando el DNS ya resuelve a la VPS.
4. Iniciá:

   ```bash
   docker compose -f docker-compose.yml -f docker-compose.vps.yml up -d --build
   docker compose ps
   ```

5. Si se añade Cloudflare, usá SSL/TLS **Full (strict)** entre Cloudflare y Caddy, mantené el firewall limitado a 80/443 y creá una política Cloudflare Access delante de `panel.tudominio.com`. Cloudflare Access es una capa adicional, no reemplaza los usuarios y roles del portal.

No uses Vercel para este proyecto: el perfil de Chromium, el escritorio virtual y los WebSockets necesitan procesos y almacenamiento persistentes.

## Backups cifrados

El script incluido transmite copias de PostgreSQL, perfil de Chromium, medios y estado TLS directamente a un repositorio [restic](https://restic.net/); restic cifra los datos en el origen. En la VPS instalá restic y configurá un destino privado compatible (S3, B2, SFTP, etc.) y su contraseña fuera del repositorio:

```bash
export RESTIC_REPOSITORY='s3:s3.amazonaws.com/mi-bucket-privado/mensajeria'
export RESTIC_PASSWORD_FILE='/root/.config/restic/mensajeria-password'
sh scripts/backup.sh
```

Programá esa orden diariamente mediante systemd timer o el planificador de la VPS y probá una restauración en una máquina aislada antes de depender de ella. Las instantáneas conservan 7 diarias, 4 semanales y 6 mensuales. Protegé también el archivo de contraseña, el acceso al destino de backup y las claves de MFA.

## Límites del MVP y siguientes pasos recomendados

- El control exclusivo se aplica al flujo de eventos de entrada del escritorio. La persona que posee el control mantiene el alcance completo que dan WhatsApp Web y Telegram Web.
- El registro de actividad guarda acciones del portal, no el contenido de mensajes ni cada acción realizada dentro de las aplicaciones web.
- Para producción, añadí enrolamiento MFA con QR, rotación de sesiones por dispositivo, alertas de salud externas, backups monitorizados y una política de actualización de imágenes Docker.
- Antes de operar con cuentas reales, definí quién es titular de cada cuenta y validá que el uso cumpla los términos de WhatsApp/Telegram y la normativa aplicable.
