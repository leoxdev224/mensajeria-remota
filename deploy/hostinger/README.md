# Despliegue en Hostinger conservando el Nginx existente

Este perfil es para una VPS Ubuntu donde Nginx ya ocupa `80/443`. No inicia Caddy y publica el portal solamente en `127.0.0.1:8080`. PostgreSQL, VNC y el controlador del escritorio permanecen exclusivamente en redes Docker internas.

## 1. Subir el paquete

Desde PowerShell en la computadora local:

```powershell
cd C:\Users\leone\Desktop\mensajeria-remota
git archive --format=tar.gz --output mensajeria-remota-hostinger.tar.gz HEAD
scp .\mensajeria-remota-hostinger.tar.gz root@IP_DE_LA_VPS:/root/
```

En la VPS:

```bash
mkdir -p /opt/mensajeria-remota
tar -xzf /root/mensajeria-remota-hostinger.tar.gz -C /opt/mensajeria-remota
cd /opt/mensajeria-remota
cp .env.example .env
docker run --rm -v "$PWD:/work" -w /work node:24-alpine node scripts/ensure-local-secrets.mjs
chmod 600 .env
sed -i 's/^COOKIE_SECURE=.*/COOKIE_SECURE=true/' .env
```

Mostrá las contraseñas bootstrap una sola vez y guardalas en un gestor seguro; no las pegues en chats ni tickets:

```bash
grep -E '^SEED_(ADMIN|OPERATOR)_(USERNAME|PASSWORD)=' .env
```

## 2. Validar y levantar de forma aislada

```bash
docker compose -f docker-compose.yml -f docker-compose.hostinger.yml config --quiet
docker compose -f docker-compose.yml -f docker-compose.hostinger.yml up -d --build
docker compose -f docker-compose.yml -f docker-compose.hostinger.yml ps
curl --fail http://127.0.0.1:8080/health
```

El overlay excluye Caddy. Quedan `db`, `desktop` y `portal` saludables, más `migrate` finalizado con código 0. `migrate` es el único servicio de aplicación con acceso administrador PostgreSQL; crea el usuario limitado y migra el esquema antes de iniciar el portal. No uses `--profile standalone-caddy` en esta VPS.

## 3. Conectar el Nginx existente

Solo para una instalación nueva: el registro DNS `A` debe apuntar a la IPv4 de la VPS. Copiá la plantilla y reemplazá el dominio. Si ya existe el sitio con Certbot, NO sobrescribas su archivo: seguí la sección de actualización.

```bash
cp deploy/hostinger/mensajeria-remota.nginx.conf.example /etc/nginx/sites-available/mensajeria-remota
sed -i 's/panel\.example\.com/panel.tudominio.com/g' /etc/nginx/sites-available/mensajeria-remota
ln -s /etc/nginx/sites-available/mensajeria-remota /etc/nginx/sites-enabled/mensajeria-remota
nginx -t
systemctl reload nginx
```

Generá el certificado usando el mismo mecanismo Certbot que ya emplean los otros sitios:

```bash
certbot --nginx -d panel.tudominio.com
nginx -t
systemctl reload nginx
```

Abrí `https://panel.tudominio.com`, ingresá con usuario y contraseña y cambiá las contraseñas bootstrap desde **Tu equipo**.

El panel ofrece **WhatsApp** y **WhatsApp Publi**. Al abrir WhatsApp Publi por primera vez, escaneá el QR de la segunda cuenta. Cada una usa su propio perfil y volumen persistente, aunque ambas salen por la misma IP de la VPS. El cambio de nombre conserva el volumen existente y la cuenta vinculada.

## Actualizar una instalación existente (seguridad, roles y optimizaciones)

Esta versión necesita reconstruir todo el conjunto y añadir `DB_APP_PASSWORD` al `.env`. No alcanza con reconstruir solo `portal` ni usar `--no-deps`. Los usuarios existentes conservan sus contraseñas; `operator` se convierte a Cajero. Solo quedan Admin y Cajero, ambos con WhatsApp, WhatsApp Publi, Telegram y Textos. No vuelve el 2FA.

1. Asegurá una copia cifrada y verificada de base, dos perfiles y medios, más un resguardo del código y `.env`. Guardá los resguardos fuera de `/opt/mensajeria-remota`, con permisos privados. No sigas sin una copia recuperable. La guía principal explica restic; el script de esta versión se puede ejecutar desde un paquete extraído aparte, permaneciendo en el directorio de la instalación actual para usar su Compose.
2. Extraé el paquete nuevo sobre el código existente **sin copiar un `.env` local encima del de producción**. Los archivos privados nunca deben estar en el paquete Git.
3. Desde `/opt/mensajeria-remota`, completá únicamente secretos faltantes:

```bash
docker run --rm -v "$PWD:/work" -w /work node:24-alpine node scripts/ensure-local-secrets.mjs
chmod 600 .env
docker compose -f docker-compose.yml -f docker-compose.hostinger.yml config --quiet
docker compose -f docker-compose.yml -f docker-compose.hostinger.yml up -d --build
docker compose -f docker-compose.yml -f docker-compose.hostinger.yml ps -a
curl --fail http://127.0.0.1:8080/health
```

El script no rota las claves ya configuradas ni cambia contraseñas existentes. Se mantienen los nombres de volúmenes `chromium-profile`, `chromium-whatsapp-2-profile`, `media-data` y `postgres-data`. PostgreSQL sigue en la versión mayor 16. No uses `down -v`, `volume prune` ni borres perfiles para solucionar un arranque.

4. En **solo** `/etc/nginx/sites-available/mensajeria-remota`, hacé un resguardo y reemplazá la línea XFF si todavía agrega el encabezado recibido del cliente:

```nginx
proxy_set_header X-Forwarded-For $remote_addr;
```

Conservá los bloques HTTPS y certificados generados por Certbot, los encabezados WebSocket y todos los demás sitios. Validá con `nginx -t` y recién entonces `systemctl reload nginx`. No vuelvas a copiar la plantilla HTTP sobre el archivo TLS actual.

5. Verificá desde afuera `https://panel.gestionmensajes.online/health`, login, cuatro botones, toma/liberación de control, subida/adjunto de foto y portapapeles de Textos. Probá dos sesiones distintas del mismo cajero: la segunda debe observar, no heredar el control. Cambiar contraseña/desactivar cuenta debe cortar el acceso remoto existente.

6. Verificá el sandbox de ambos Chromium con las instrucciones de [desktop/README.md](../../desktop/README.md). Si Ubuntu/AppArmor bloquea namespaces, revisá `docker compose ... logs desktop` y los logs de denegación del kernel. No desactives AppArmor/seguridad global ni agregues `--no-sandbox`; mantené la actualización detenida hasta ajustar una política específica del host. La comprobación local en Docker Desktop no prueba compatibilidad con este kernel.

No se ejecutan cambios sobre Nginx, DNS, certificados o las otras aplicaciones desde el repositorio. Las instrucciones de esta sección son manuales.

Esta actualización incorpora también los diez puntos de [PERFORMANCE.md](../../PERFORMANCE.md). Conserva los perfiles y no cambia contraseñas. Reconstruí el conjunto con el comando anterior y recargá el panel: los nuevos recursos tienen URL versionada. Probá abrir Biblioteca (páginas de 50), subir una foto, buscar por etiqueta, cambiar de página y reabrir Textos. La cuota de subida y el control del escritorio siguen verificados en el servidor, sin caché de permisos. No es necesario modificar Nginx por estas optimizaciones; la corrección XFF anterior solo aplica si aún estaba pendiente.

## Importar fotos organizadas y el PDF de textos

Copiá los cuatro ZIP y `TEXTOS (1).pdf` a `/root/mensajeria-import/` sin cambiar sus nombres. El importador valida las rutas, exige exactamente las 185 imágenes esperadas, conserva sus cuatro carpetas y guarda el PDF en el volumen privado:

```bash
chmod 0755 scripts/import-shared-content.sh
scripts/import-shared-content.sh
docker compose -f docker-compose.yml -f docker-compose.hostinger.yml up -d --build desktop portal
```

En el selector de archivos del navegador remoto aparecerá **Fotos organizadas** dentro de Home. El botón **Textos** abre `TEXTOS.pdf` en una tercera ventana del mismo Chromium; el texto copiado allí queda disponible al volver a WhatsApp o Telegram y usar `Ctrl+V`.

**Reabrir PDF**, debajo de Textos, restaura el documento cuando se abrió un enlace o se cerró la ventana. Exige tener el control, funciona para Admin y Cajero y no reinicia las cuentas de mensajería. Para incorporar esta opción hay que reconstruir `desktop` y `portal`, no solo recargar el panel. Si todavía está pendiente la actualización de seguridad anterior, seguí primero esa sección completa (incluido `migrate`). No se actualiza automáticamente la VPS.

## Operaciones

```bash
cd /opt/mensajeria-remota
docker compose -f docker-compose.yml -f docker-compose.hostinger.yml ps
docker compose -f docker-compose.yml -f docker-compose.hostinger.yml logs --tail=100 portal desktop db
docker compose -f docker-compose.yml -f docker-compose.hostinger.yml restart portal desktop
```

Para actualizar, extraé un paquete nuevo en una ruta temporal, conservá el `.env` y los volúmenes Docker, y ejecutá nuevamente `up -d --build`. No uses `docker compose down -v`: eliminaría la base de datos, ambos perfiles de Chromium y las imágenes.
