# Sesión privada compartida de mensajería — MVP local

MVP para compartir **dos sesiones persistentes e independientes de WhatsApp Web** y una sesión de Telegram Web desde una VPS. Los operadores entran al panel desde su navegador; nunca reciben SSH ni acceso directo a VNC. Los navegadores remotos son los que se comunican con los servicios, por lo que todos observan la IP de la VPS.

> Estado: base local ejecutable. No contiene credenciales, dominio, sesiones de WhatsApp/Telegram ni servicios publicados.

## Prototipo nativo para la VPS Windows

La carpeta [`windows-prototype`](./windows-prototype) contiene una prueba técnica que ejecuta Chrome directamente en Windows, sin Docker, WSL, VNC ni acceso al escritorio completo. Transmite únicamente la pestaña activa mediante CDP, guarda el perfil en disco y escucha solo en `127.0.0.1:8090`. Esto permite validar en la máquina local la persistencia y compatibilidad antes de integrarlo con el portal, Caddy y PM2 de la VPS Windows.

No reemplaza todavía al portal autenticado ni debe publicarse directamente. Las instrucciones y pruebas están en [`windows-prototype/README.md`](./windows-prototype/README.md).

## Arquitectura

```mermaid
flowchart LR
  U[Admin u Operador\nNavegador propio] -->|HTTPS / WSS| C[Caddy]
  C --> P[Portal Node.js\nautenticación + roles]
  P <--> D[(PostgreSQL\nusuarios, sesiones, auditoría)]
  P -->|WebSocket RFB filtrado\nsolo un controlador| X[Chromium en escritorio virtual]
  P -->|API interna autenticada\nselección de aplicación| X
  X -->|perfil principal| W1[WhatsApp 1 / Telegram / Textos]
  X -->|segundo perfil persistente| W2[WhatsApp 2]
  P --> M[(Biblioteca de imágenes)]
  M -->|solo lectura| X
```

La única conexión publicada por Compose es Caddy. PostgreSQL, el puerto VNC `5901` y el controlador de ventanas `6081` están en redes Docker internas y no tienen `ports:`. El contenedor de escritorio tiene además una red de egreso sin puertos publicados para que WhatsApp y Telegram alcancen Internet. El portal termina la autenticación y traduce WebSocket a VNC; cuando un usuario no posee el bloqueo, descarta los eventos RFB de teclado, puntero y portapapeles antes de que alcancen Chromium. El modo de solo vista no depende solamente de ocultar botones en el navegador.

El panel usa una interfaz tipo Ferdium. **WhatsApp 1**, Telegram y Textos son ventanas `app-mode` del perfil principal de Chromium. **WhatsApp 2** se ejecuta en un segundo proceso y perfil persistente, de modo que conserva cookies y autenticación independientes. Cambiar de servicio solo activa la ventana correspondiente; no expone pestañas, barra de direcciones o el escritorio al usuario.

El servicio **Textos** abre el PDF compartido en una tercera ventana del mismo Chromium. Esto permite copiar un comentario y pegarlo en WhatsApp o Telegram dentro del mismo escritorio remoto. Las campañas de imágenes importadas aparecen en Home como **Fotos organizadas**, conservando sus carpetas originales.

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
├── deploy/systemd/         # Timers de backup y control de salud para la VPS
├── scripts/                # Secretos locales, backup, restore y control de salud
├── .github/workflows/ci.yml# Pruebas y build en cada cambio del repositorio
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

2. Generá todos los secretos locales faltantes y luego revisá las cuentas bootstrap:

   ```powershell
   node scripts/ensure-local-secrets.mjs
   ```

   El script completa `.env` sin mostrar los valores. Mantiene claves independientes para PostgreSQL, firma de sesiones, cifrado de datos y control interno del escritorio. No guardes `.env` en Git.

3. Levantá el conjunto:

   ```powershell
   docker compose up --build -d
   docker compose ps
   ```

4. Abrí `http://localhost:8080`, iniciá sesión con los usuarios configurados y elegí **Tomar control**. Usá **WhatsApp 1**, **WhatsApp 2**, **Telegram** y **Textos** para cambiar de ventana. La primera vez, vinculá WhatsApp 2 escaneando su propio QR; su sesión se conservará en un volumen distinto del de WhatsApp 1.

5. Probá la biblioteca: subí una imagen desde el panel. En el selector de adjunto de WhatsApp/Telegram, dentro del Chromium remoto, elegí la ruta que aparece junto a esa imagen, por ejemplo `/shared/images/3ee…​.png`.

Verificación rápida:

```powershell
docker compose ps
docker compose logs --tail=100 portal desktop
Invoke-WebRequest http://localhost:8080/health
```

Los cuatro contenedores deben figurar como `healthy`. Para detenerlos sin perder los perfiles ni las sesiones: `docker compose down`. **No** agregues `-v` salvo que quieras borrar deliberadamente la base de datos, ambos perfiles Chromium y las imágenes.

## Pruebas automáticas

Las pruebas unitarias no necesitan que Docker esté iniciado:

```powershell
npm --prefix app test
```

La suite de integración requiere el conjunto local activo y usa las cuentas definidas en el `.env` ignorado por Git:

```powershell
npm --prefix app run test:integration
```

La suite comprueba salud, autenticación, roles, control exclusivo, toma forzada por el admin, selección de WhatsApp 1/2 y Telegram, enrolamiento MFA con QR, códigos de recuperación y permisos/búsqueda/etiquetas de la biblioteca. Crea una imagen PNG mínima y elimina todos sus datos temporales al terminar. Solo quedan los registros de auditoría esperables de la prueba. Si las credenciales bootstrap fueron cambiadas, definí `TEST_ADMIN_USERNAME`, `TEST_ADMIN_PASSWORD`, `TEST_OPERATOR_USERNAME` y `TEST_OPERATOR_PASSWORD` en el `.env`; para un admin que ya tenga MFA también podés definir `TEST_ADMIN_TOTP_SECRET`.

El workflow de GitHub Actions ejecuta pruebas, `npm audit`, validación de Compose y build de imágenes. Está preparado en el repositorio, pero no publica ni despliega nada.

## Seguridad implementada en el MVP

- Contraseñas con bcrypt (coste 12), cookies HTTP-only `SameSite=Strict`, JWT firmado con registro de sesión en PostgreSQL y vencimiento configurable (8 h por defecto).
- Protección de origen en acciones de escritura, cabeceras restrictivas y rate limit básico de inicio de sesión por IP/usuario.
- Roles verificados del lado del servidor, no solo en la UI.
- MFA TOTP RFC 6238 enrolable desde **Seguridad**, con QR, confirmación y diez códigos de recuperación de un solo uso. Los secretos TOTP se cifran en PostgreSQL mediante AES-256-GCM; los códigos de recuperación se guardan como hashes. El admin puede restablecer MFA de otra cuenta, pero nunca ver su secreto.
- Panel de sesiones activas con última actividad, revocación individual y cierre de las demás sesiones. Las sesiones revocadas o vencidas se depuran automáticamente.
- Auditoría de inicios de sesión, accesos al escritorio, tomas/liberaciones de control, cambios de usuarios, MFA y biblioteca. Las IP se almacenan como hash con clave, no en texto plano. `AUDIT_RETENTION_DAYS` controla la retención (180 días por defecto).
- La biblioteca aplica cuota total y límite de archivos, permite buscar por nombre/etiqueta y admite hasta diez etiquetas normalizadas por imagen.
- La biblioteca se monta en el escritorio como `:ro`. Chromium puede leer archivos seleccionados, pero no puede alterar el volumen de medios directamente.
- VNC usa `SecurityTypes None` **únicamente dentro de la red Docker interna**. Nunca expongas el puerto 5901, ni publiques el contenedor `desktop`.
- El controlador de ventanas escucha en `6081` solo dentro de Docker, exige un token compartido con el portal y permite activar exclusivamente WhatsApp 1, WhatsApp 2, Telegram o Textos. No publiques ese puerto.
- Chromium se ejecuta con `--no-sandbox` porque la variante setuid/namespaces fue probada y el kernel la bloqueó dentro del contenedor. No se concede `SYS_ADMIN`: el contenedor continúa sin privilegios y aislado por Docker. Antes de producción conviene evaluar una imagen de navegador endurecida o un perfil específicamente diseñado para reactivar el sandbox interno.

## Despliegue posterior en Ubuntu 24.04

Si la VPS ya utiliza Nginx para otros sitios, no uses el overlay de Caddy. El despliegue aislado para ese escenario está documentado en [`deploy/hostinger/README.md`](./deploy/hostinger/README.md) y usa [`docker-compose.hostinger.yml`](./docker-compose.hostinger.yml): expone el portal únicamente en `127.0.0.1:8080` y conserva Nginx como terminador HTTPS.

1. Creá una VPS con 4 vCPU, 8 GB RAM y 60–80 GB SSD; instalá Docker Engine y el plugin Compose desde el repositorio oficial de Docker.
2. Cloná el repositorio privado en la VPS, creá un `.env` privado (`chmod 600 .env`) y definí:

   ```dotenv
   CADDY_SITE_ADDRESS=panel.tudominio.com
   COOKIE_SECURE=true
   JWT_SECRET=<valor aleatorio de 32+ caracteres>
   DATA_ENCRYPTION_KEY=<32 bytes aleatorios codificados en Base64>
   DESKTOP_CONTROL_TOKEN=<token aleatorio independiente>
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

El script incluido transmite copias de PostgreSQL, ambos perfiles de Chromium, medios y estado TLS directamente a un repositorio [restic](https://restic.net/); restic cifra los datos en el origen. En la VPS instalá restic y configurá un destino privado compatible (S3, B2, SFTP, etc.) y su contraseña fuera del repositorio:

```bash
export RESTIC_REPOSITORY='s3:s3.amazonaws.com/mi-bucket-privado/mensajeria'
export RESTIC_PASSWORD_FILE='/root/.config/restic/mensajeria-password'
sh scripts/backup.sh
```

Durante la copia se detiene brevemente el escritorio para obtener un perfil Chromium coherente y se reinicia incluso si el backup falla. Cada componente conserva 7 copias diarias, 4 semanales y 6 mensuales de manera independiente. El script ejecuta además una verificación parcial del repositorio; `RESTIC_CHECK_SUBSET` permite ajustar la fracción.

En Ubuntu, copiá las unidades incluidas y activá los timers:

```bash
sudo cp deploy/systemd/shared-messenger-*.service deploy/systemd/shared-messenger-*.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now shared-messenger-backup.timer shared-messenger-health.timer
systemctl list-timers 'shared-messenger-*'
```

Guardá `RESTIC_REPOSITORY` y `RESTIC_PASSWORD_FILE` con permisos restrictivos en `/etc/mensajeria-remota/backup.env`. El health timer comprueba los cuatro contenedores y `/health`; conectalo a las alertas del proveedor para recibir fallos de unidades systemd.

### Restauración de emergencia

`scripts/restore.sh` sobrescribe base, perfiles y volúmenes; por eso exige la confirmación exacta `RESTORE_CONFIRM=shared-messenger-restore`. Ejecutalo solamente en una VPS nueva o aislada, con el mismo `.env` y el repositorio restic configurado:

```bash
export RESTORE_CONFIRM=shared-messenger-restore
sh scripts/restore.sh
sh scripts/healthcheck.sh
```

Podés fijar snapshots concretos con `RESTORE_DATABASE_SNAPSHOT`, `RESTORE_CHROMIUM_SNAPSHOT`, `RESTORE_CHROMIUM_WHATSAPP_2_SNAPSHOT`, `RESTORE_MEDIA_SNAPSHOT` y `RESTORE_CADDY_SNAPSHOT`; si se omiten, usa el último snapshot de cada componente. Practicá y documentá una restauración aislada antes de trabajar con cuentas reales. Protegé también la contraseña de restic, el acceso al destino y `DATA_ENCRYPTION_KEY`: sin esta última no se pueden descifrar los secretos MFA restaurados.

## Límites del MVP y siguientes pasos recomendados

- El control exclusivo se aplica al flujo de eventos de entrada del escritorio. La persona que posee el control mantiene el alcance completo que dan WhatsApp Web y Telegram Web.
- El registro de actividad guarda acciones del portal, no el contenido de mensajes ni cada acción realizada dentro de las aplicaciones web.
- Para producción aún faltan alertas externas conectadas a los timers, una restauración ensayada, rotación periódica de dependencias/imágenes y una revisión de endurecimiento específica de Chromium.
- Antes de operar con cuentas reales, definí quién es titular de cada cuenta y validá que el uso cumpla los términos de WhatsApp/Telegram y la normativa aplicable.
