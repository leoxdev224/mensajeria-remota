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
docker run --rm -v "$PWD:/work" -w /work node:22-alpine node scripts/ensure-local-secrets.mjs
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

El overlay coloca `caddy` en un perfil optativo, por lo que el comando anterior inicia únicamente `db`, `desktop` y `portal`. No uses `--profile standalone-caddy` en esta VPS.

## 3. Conectar el Nginx existente

Antes de este paso, el registro DNS `A` del subdominio elegido debe apuntar a la IPv4 de la VPS. Copiá la plantilla y reemplazá el dominio:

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

Al actualizar desde una versión con 2FA, las cuentas existentes pasan a ingresar con su contraseña habitual. No se requiere ejecutar SQL ni modificar el `.env`. Para esta actualización de interfaz y acceso basta con reconstruir `portal`; no hace falta reiniciar el escritorio:

```bash
docker compose -f docker-compose.yml -f docker-compose.hostinger.yml up -d --build --no-deps portal
```

## Importar fotos organizadas y el PDF de textos

Copiá los cuatro ZIP y `TEXTOS (1).pdf` a `/root/mensajeria-import/` sin cambiar sus nombres. El importador valida las rutas, exige exactamente las 185 imágenes esperadas, conserva sus cuatro carpetas y guarda el PDF en el volumen privado:

```bash
chmod 0755 scripts/import-shared-content.sh
scripts/import-shared-content.sh
docker compose -f docker-compose.yml -f docker-compose.hostinger.yml up -d --build desktop portal
```

En el selector de archivos del navegador remoto aparecerá **Fotos organizadas** dentro de Home. El botón **Textos** abre `TEXTOS.pdf` en una tercera ventana del mismo Chromium; el texto copiado allí queda disponible al volver a WhatsApp o Telegram y usar `Ctrl+V`.

## Operaciones

```bash
cd /opt/mensajeria-remota
docker compose -f docker-compose.yml -f docker-compose.hostinger.yml ps
docker compose -f docker-compose.yml -f docker-compose.hostinger.yml logs --tail=100 portal desktop db
docker compose -f docker-compose.yml -f docker-compose.hostinger.yml restart portal desktop
```

Para actualizar, extraé un paquete nuevo en una ruta temporal, conservá el `.env` y los volúmenes Docker, y ejecutá nuevamente `up -d --build`. No uses `docker compose down -v`: eliminaría la base de datos, ambos perfiles de Chromium y las imágenes.
