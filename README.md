# Sesión privada compartida de mensajería — MVP local

MVP para compartir **dos sesiones persistentes e independientes de WhatsApp Web** y una sesión de Telegram Web desde una VPS. Los operadores entran al panel desde su navegador; nunca reciben SSH ni acceso directo a VNC. Los navegadores remotos son los que se comunican con los servicios, por lo que todos observan la IP de la VPS.

> Estado: base local ejecutable. No contiene credenciales, dominio, sesiones de WhatsApp/Telegram ni servicios publicados.

## Prototipo nativo para la VPS Windows

La carpeta [`windows-prototype`](./windows-prototype) contiene una prueba técnica que ejecuta Chrome directamente en Windows, sin Docker, WSL, VNC ni acceso al escritorio completo. Transmite únicamente la pestaña activa mediante CDP, guarda el perfil en disco y escucha solo en `127.0.0.1:8090`. Esto permite validar en la máquina local la persistencia y compatibilidad antes de integrarlo con el portal, Caddy y PM2 de la VPS Windows.

No reemplaza todavía al portal autenticado ni debe publicarse directamente. Las instrucciones y pruebas están en [`windows-prototype/README.md`](./windows-prototype/README.md).

## Arquitectura

```mermaid
flowchart LR
  U[Admin o Cajero\nNavegador propio] -->|HTTPS / WSS| C[Caddy o Nginx]
  C --> P[Portal Node.js\nautenticación + roles]
  P <--> D[(PostgreSQL\nusuarios, sesiones, auditoría)]
  P -->|WebSocket RFB filtrado\nsolo un controlador| X[Chromium en escritorio virtual]
  P -->|API interna autenticada\nselección de aplicación| X
  X -->|perfil principal| W1[WhatsApp / Telegram / Textos]
  X -->|segundo perfil persistente| W2[WhatsApp Publi]
  P --> M[(Biblioteca de imágenes)]
  M -->|solo lectura| X
```

La única conexión publicada por Compose es Caddy. PostgreSQL, el puerto VNC `5901` y el controlador de ventanas `6081` están en redes Docker internas y no tienen `ports:`. El contenedor de escritorio tiene además una red de egreso sin puertos publicados para que WhatsApp y Telegram alcancen Internet. El portal termina la autenticación y traduce WebSocket a VNC; cuando un usuario no posee el bloqueo, descarta los eventos RFB de teclado, puntero y portapapeles antes de que alcancen Chromium. El modo de solo vista no depende solamente de ocultar botones en el navegador.

El panel usa una barra lateral con las conversaciones y herramientas del equipo. **WhatsApp**, Telegram y Textos son ventanas `app-mode` del perfil principal de Chromium. **WhatsApp Publi** se ejecuta en un segundo proceso y perfil persistente, de modo que conserva cookies y autenticación independientes. Cambiar de servicio solo activa la ventana correspondiente. La interfaz utiliza tonos claros, iconos y controles adaptados a pantallas pequeñas.

El servicio **Textos** abre el PDF compartido en una tercera ventana del mismo Chromium. Esto permite copiar un comentario y pegarlo en WhatsApp o Telegram dentro del mismo escritorio remoto. Las campañas de imágenes importadas aparecen en Home como **Fotos organizadas**, conservando sus carpetas originales.

Si un enlace del documento lleva a otra página, elegí **Reabrir PDF**, debajo de Textos, con el control tomado. La acción recupera el documento original incluso si su ventana se cerró, sin reiniciar Chromium ni cerrar WhatsApp o Telegram. Está disponible para Admin y Cajero; no permite elegir URLs o archivos arbitrarios. Si el PDF no fue importado, muestra un aviso para contactar al administrador.

## Roles incluidos

| Capacidad | Admin | Cajero |
| --- | --- | --- |
| Ver y controlar Chromium | Sí | Sí, de a una persona a la vez |
| WhatsApp, WhatsApp Publi, Telegram y Textos | Sí | Sí |
| Solicitar / soltar control | Sí | Sí |
| Forzar la toma de control | Sí | No |
| Subir y usar imágenes | Sí | Sí |
| Eliminar imágenes | Sí | No |
| Crear, activar o desactivar usuarios | Sí | No |
| Consultar auditoría | Sí | No |
| Reautenticar WhatsApp/Telegram con QR | Sí, desde Chromium | Puede hacerlo técnicamente si obtiene control |

La última fila es una consecuencia inevitable de compartir un navegador real. No existe una forma segura de convertir WhatsApp Web o Telegram Web en “solo enviar” desde esta arquitectura. Para ese permiso estricto será necesario pasar a WhatsApp Cloud API/Telegram Bot API o a una interfaz propia con APIs oficiales.

Solo existen los roles `admin` y `cashier`. Los antiguos `operator` se convierten automáticamente a Cajero, conservando usuarios y contraseñas. No existe el rol Publicista. El nombre de variable `SEED_OPERATOR_*` se mantiene por compatibilidad, pero crea un Cajero. Los dos perfiles de WhatsApp comparten escritorio, portapapeles, biblioteca y un único turno de control; sus cookies y cuentas siguen siendo independientes.

La limpieza de código conserva esa compatibilidad: los JWT nuevos solo contienen identidad y vencimiento; los anteriores siguen siendo válidos, pero el rol siempre se consulta en PostgreSQL. El esquema nuevo ya no crea la tabla antigua `control_locks`; si existe en una instalación anterior, se deja intacta, sin borrar datos. El control actual continúa usando `workspace_locks`, asociado a una sesión concreta. Se conservan también las rutas de compatibilidad de noVNC y el prototipo Windows independiente.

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

Requisitos: Docker Desktop con Compose moderno y al menos 6 GB de RAM asignada a Docker (8 GB recomendados), más Node.js 24 LTS para las herramientas locales. La primera compilación descarga las imágenes y Chromium.

1. Copiá el ejemplo de configuración:

   ```powershell
   Copy-Item .env.example .env
   ```

2. Generá todos los secretos locales faltantes y luego revisá las cuentas bootstrap:

   ```powershell
   node scripts/ensure-local-secrets.mjs
   ```

   El script completa `.env` sin mostrar los valores ni rotar secretos existentes. Mantiene claves independientes para PostgreSQL administrador, conexión limitada del portal (`DB_APP_PASSWORD`), sesiones y control del escritorio. No guardes `.env` en Git. En instalaciones existentes ejecutalo también antes de actualizar.

3. Levantá el conjunto:

   ```powershell
   docker compose up --build -d
   docker compose ps
   ```

4. Abrí `http://localhost:8080`, ingresá con tu usuario y contraseña y elegí **Empezar a usar**. Usá **WhatsApp**, **WhatsApp Publi**, **Telegram** y **Textos** para cambiar de ventana. La primera vez, vinculá WhatsApp Publi escaneando su propio QR; su sesión se conservará en un volumen distinto del de WhatsApp.

5. Probá la biblioteca: subí una imagen desde el panel. En el selector de adjunto de WhatsApp/Telegram, dentro del Chromium remoto, elegí la ruta que aparece junto a esa imagen, por ejemplo `/shared/images/3ee…​.png`.

Verificación rápida:

```powershell
docker compose ps
docker compose logs --tail=100 portal desktop
Invoke-WebRequest http://localhost:8080/health
```

`db`, `desktop`, `portal` y `caddy` deben figurar como `healthy`; `migrate` debe terminar con código 0, no mantenerse corriendo. Para detenerlos sin perder perfiles ni sesiones: `docker compose down`. **No** agregues `-v`: elimina los datos persistentes. Si el puerto 8080 está ocupado, definí `HTTP_PORT=8088` en `.env` y abrí `http://localhost:8088`.

## Pruebas automáticas

Las pruebas unitarias no necesitan que Docker esté iniciado:

```powershell
npm --prefix app test
```

La suite de integración requiere el conjunto local activo y usa las cuentas definidas en el `.env` ignorado por Git:

```powershell
npm --prefix app run test:integration
```

Si usás otro puerto, definí primero `$env:TEST_BASE_URL='http://127.0.0.1:8088'` en PowerShell. Ejecutá estas pruebas sobre una instalación de desarrollo: crean sesiones, toman el control y generan eventos de auditoría.

La suite comprueba salud, acceso con usuario y contraseña, roles, control exclusivo, toma forzada por el admin, selección de WhatsApp/WhatsApp Publi y Telegram y permisos/búsqueda/etiquetas de la biblioteca. Crea una imagen PNG mínima y elimina sus datos temporales al terminar. Solo quedan los registros de auditoría esperables de la prueba. Si las credenciales bootstrap fueron cambiadas, definí `TEST_ADMIN_USERNAME`, `TEST_ADMIN_PASSWORD`, `TEST_OPERATOR_USERNAME` y `TEST_OPERATOR_PASSWORD` en el `.env`.

El workflow ejecuta pruebas, `npm audit`, Compose, build, integración con contenedores y pruebas de backup. No publica ni despliega nada. La matriz de correcciones de los diez hallazgos está en [SECURITY.md](./SECURITY.md).

Las diez mejoras de rendimiento y reducción de duplicación están documentadas en [PERFORMANCE.md](./PERFORMANCE.md): biblioteca bajo demanda y paginada, miniaturas, cachés acotados, formularios seguros frente a dobles envíos, polling compartido, listas incrementales y recursos versionados. Las comprobaciones de sesión, roles, control y cuota real no se sustituyen por cachés.

## Seguridad implementada en el MVP

- Contraseñas con bcrypt (coste 12), cookies HTTP-only `SameSite=Strict`, JWT firmado con registro de sesión en PostgreSQL y vencimiento configurable (8 h por defecto).
- Protección de origen en mutaciones y WebSockets; cabeceras restrictivas y límites de login persistidos en PostgreSQL (IP, cuenta y global). El proxy debe reemplazar, no confiar, en `X-Forwarded-For` del cliente.
- Roles verificados del lado del servidor, no solo en la UI.
- El acceso utiliza únicamente usuario y contraseña. La verificación 2FA fue retirada también del servidor; las cuentas existentes ingresan sin código. Las antiguas columnas MFA se conservan sin uso para evitar una migración destructiva; las variables `DATA_ENCRYPTION_KEY` y `BOOTSTRAP_ADMIN_TOTP_SECRET` ya no se utilizan y pueden quedar en un `.env` anterior sin afectar el arranque.
- Revocación de sesiones que cierra inmediatamente sus WebSockets; los cambios externos se detectan en aproximadamente un segundo. El control pertenece a una sesión concreta, no a todos los accesos del mismo usuario.
- Auditoría de inicios de sesión, accesos al escritorio, tomas/liberaciones de control, cambios de usuarios y biblioteca. Las IP se almacenan como hash con clave, no en texto plano. `AUDIT_RETENTION_DAYS` controla la retención (180 días por defecto).
- Imágenes decodificadas y recodificadas a WebP, con límites de bytes, píxeles, tiempo y concurrencia. Cuota física serializada con un bloqueo PostgreSQL; limpieza ante errores y recuperación de operaciones interrumpidas al arrancar. Los medios importados también cuentan en la cuota.
- La biblioteca se monta en el escritorio como `:ro`. Chromium puede leer archivos seleccionados, pero no puede alterar el volumen de medios directamente.
- VNC usa `SecurityTypes None` **únicamente dentro de la red Docker interna**. Nunca expongas el puerto 5901, ni publiques el contenedor `desktop`.
- El controlador de ventanas escucha en `6081` solo dentro de Docker, exige un token compartido con el portal y permite activar exclusivamente WhatsApp, WhatsApp Publi, Telegram o Textos. El identificador interno `whatsapp2` y el volumen `chromium-whatsapp-2-profile` se conservan para mantener las sesiones existentes. No publiques ese puerto.
- Chromium corre como usuario sin privilegios, con sandbox de namespaces activo y seccomp específico, sin `SYS_ADMIN`, `privileged` ni `--no-sandbox`. Si el host bloquea el sandbox, el escritorio falla y debe corregirse la política del host; no hay fallback inseguro. Ver [desktop/README.md](./desktop/README.md).
- El portal corre sin root, con filesystem raíz de solo lectura, recursos acotados y usuario PostgreSQL sin superusuario ni permisos DDL. Solo el servicio transitorio `migrate` recibe las credenciales de administrador de PostgreSQL.
- El parser RFB valida el flujo completo (fragmentos y mensajes concatenados); se limitan payload, portapapeles, colas, frecuencia y conexiones WebSocket.

## Despliegue posterior en Ubuntu 24.04

Si la VPS ya utiliza Nginx para otros sitios, no uses el overlay de Caddy. El despliegue aislado para ese escenario está documentado en [`deploy/hostinger/README.md`](./deploy/hostinger/README.md) y usa [`docker-compose.hostinger.yml`](./docker-compose.hostinger.yml): expone el portal únicamente en `127.0.0.1:8080` y conserva Nginx como terminador HTTPS.

1. Creá una VPS con 4 vCPU, 8 GB RAM y 60–80 GB SSD; instalá Docker Engine y el plugin Compose desde el repositorio oficial de Docker.
2. Cloná el repositorio privado en la VPS, creá un `.env` privado (`chmod 600 .env`) y definí:

   ```dotenv
   CADDY_SITE_ADDRESS=panel.tudominio.com
   COOKIE_SECURE=true
   JWT_SECRET=<valor aleatorio de 32+ caracteres>
   DESKTOP_CONTROL_TOKEN=<token aleatorio independiente>
   POSTGRES_PASSWORD=<valor aleatorio largo>
   DB_APP_PASSWORD=<otro valor aleatorio largo>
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

El script guarda un único snapshot coherente de PostgreSQL, ambos perfiles, medios, `.env` y estado TLS de Caddy si existe. Usa staging local privado (permiso 0700) y luego [restic](https://restic.net/) cifra el paquete antes de enviarlo. Necesitás Bash, restic, Python 3 y espacio temporal libre para las copias comprimidas y el bundle. Configurá un destino privado fuera de la VPS y guardá su contraseña fuera del repositorio:

```bash
export RESTIC_REPOSITORY='s3:s3.amazonaws.com/mi-bucket-privado/mensajeria'
export RESTIC_PASSWORD_FILE='/root/.config/restic/mensajeria-password'
restic init  # Solo para un repositorio nuevo.
bash scripts/backup.sh
```

Durante la captura coherente local se detienen portal y escritorio, y se reinician incluso si falla un productor. Vuelven a arrancar antes de empaquetar y enviar el backup: el tiempo de subida, poda o verificación remota no prolonga la pausa. No se crea un snapshot si falla `pg_dump` o una exportación de volumen. La retención es 7 diarias, 4 semanales y 6 mensuales del paquete completo. Se verifica una parte del repositorio (`RESTIC_CHECK_SUBSET`). Por defecto usa el overlay Hostinger; para Caddy exclusivo definí `DEPLOYMENT_MODE=standalone`, y para desarrollo `DEPLOYMENT_MODE=local`. El proyecto predeterminado es `shared-messenger`.

En Ubuntu, copiá las unidades incluidas y activá los timers:

```bash
sudo cp deploy/systemd/shared-messenger-*.service deploy/systemd/shared-messenger-*.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now shared-messenger-backup.timer shared-messenger-health.timer
systemctl list-timers 'shared-messenger-*'
```

Guardá esas variables con permisos restrictivos en `/etc/mensajeria-remota/backup.env`. El health timer comprueba `db`, `desktop`, `portal` y `/health`; conectalo a alertas externas. Nginx, su certificado y su renovación se respaldan aparte si usás Hostinger: el paquete no modifica los otros sitios del servidor.

### Restauración de emergencia

`scripts/restore.sh` sobrescribe base, perfiles y volúmenes; por eso exige la confirmación exacta `RESTORE_CONFIRM=shared-messenger-restore`. Ejecutalo solamente en una VPS nueva o aislada, con el mismo `.env` y el repositorio restic configurado:

```bash
export RESTORE_CONFIRM=shared-messenger-restore
bash scripts/restore.sh
sh scripts/healthcheck.sh
```

Elegí el paquete completo con `RESTORE_SNAPSHOT=<id>` (por defecto `latest`). Se valida íntegramente antes de tocar servicios o datos: componentes completos, gzip/tar, rutas y enlaces. La carga SQL usa una sola transacción, sin borrar previamente la base. Si `.env` difiere, se detiene: revisá los secretos y usá `RESTORE_ENV=true` solo en el host aislado de recuperación. Las escrituras a múltiples volúmenes no son una transacción global; un fallo de disco exige mantener el servicio detenido y repetir desde el snapshot. Los snapshots viejos por componente se conservan, pero requieren el procedimiento de recuperación de su versión; el nuevo script no mezcla componentes de fechas diferentes.

Prueba automatizada sin datos reales (Bash, restic y Python 3): `bash scripts/test-backup-safety.sh`. Usa un Docker simulado y un repositorio restic temporal real; comprueba fallos de productores, ida y vuelta cifrada y rechazo de archivos corruptos/enlaces inseguros. No sustituye un simulacro de recuperación completo en otra VPS.

## Límites del MVP y siguientes pasos recomendados

- El control exclusivo se aplica al flujo de eventos de entrada del escritorio. La persona que posee el control mantiene el alcance completo que dan WhatsApp Web y Telegram Web.
- El registro de actividad guarda acciones del portal, no el contenido de mensajes ni cada acción realizada dentro de las aplicaciones web.
- Para producción faltan alertas externas, un simulacro completo de recuperación, rotación periódica de dependencias/imágenes y verificar el sandbox en el kernel/AppArmor de la VPS. Pasar pruebas locales no equivale a desplegar o validar ese servidor.
- Antes de operar con cuentas reales, definí quién es titular de cada cuenta y validá que el uso cumpla los términos de WhatsApp/Telegram y la normativa aplicable.
