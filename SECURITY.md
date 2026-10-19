# Correcciones de la revisión de seguridad

Alcance: portal Docker/Linux. El prototipo Windows es experimental, no está
incluido en este endurecimiento y no debe exponerse a Internet.

## Los diez hallazgos

| # | Riesgo | Cambio implementado | Verificación |
| --- | --- | --- | --- |
| 1 | El filtro solo inspeccionaba el primer byte de cada frame WebSocket | Parser de flujo RFB con límites y rechazo de mensajes desconocidos; autoriza cada mensaje completo, aunque esté concatenado o fragmentado | Unitarias en todos los puntos de corte y pasarela WebSocket/TCP real |
| 2 | IP falsificable y limitador volátil/no acotado | Un salto de proxy confiable; Nginx reemplaza XFF; contadores atómicos persistentes por IP, cuenta y global, con expiración | Prueba de XFF inyectado; integración de login |
| 3 | WebSocket conservaba acceso revocado y el control se compartía por usuario | Conexiones indexadas por sesión/usuario; cierre al revocar y chequeo periódico; lease ligado al ID de sesión; input sin caché de autorización | Revocación real, cuenta deshabilitada y prueba de dos sesiones del mismo cajero |
| 4 | Firma de imagen insuficiente, cuota en carrera y archivos huérfanos | Decodificación/recodificación Sharp, límites de píxeles/tiempo; cuota física bajo bloqueo transaccional; compensación y recuperación de archivos al arrancar | PNG real aceptado, firma truncada rechazada; integración de subida/borrado |
| 5 | Consumo sin límite en WebSocket/contenedores | Máximo de payload, cola, mensajes, clipboard y conexiones; timeout HTTP/handshake; límites CPU/RAM/PID y dos decodificadores de imagen concurrentes | Payload excesivo desconectado, cuarta conexión rechazada y Compose validado |
| 6 | Chromium sin sandbox y runtime desactualizado | Namespace sandbox activo; seccomp específico, sin SYS_ADMIN; entorno limpio para Chromium; Node 24 y rebuild de Debian/PostgreSQL 16 | Renderers vivos con NoNewPrivs, seccomp y namespaces anidados en Docker local; ambos perfiles y noVNC funcionan |
| 7 | Portal conectado como superusuario PostgreSQL | Servicio `migrate` de una sola ejecución con administrador; portal usa `messenger_app`, sin superusuario/creación de roles, bases o tablas | Consulta del usuario efectivo y privilegios reales dentro del portal |
| 8 | Un productor de backup fallido podía dar éxito; restore destruía datos antes de validar | Bash pipefail, staging privado, paquete coherente único, validación antes de mutaciones y SQL transaccional; reinicio garantizado tras backup fallido | restic real con Docker simulado: productores fallidos, roundtrip cifrado, bundle corrupto y symlinks inseguros |
| 9 | bcrypt truncaba contraseñas mayores de 72 bytes | Validación de longitud UTF-8 en creación, cambios y login, sin truncar | Pruebas ASCII/multibyte y API con contraseña de 73 bytes |
| 10 | UUID en mayúsculas eludía autoprotección; cambios admin no atómicos | Canonicalización UUID; transacción y advisory lock para cambios, última cuenta admin activa protegida, actor revalidado y sesiones revocadas en la misma transacción | API de autoprotección con UUID uppercase; rutas inválidas y roles obsoletos rechazados |

## Permisos acordados

Solo `admin` y `cashier` (Cajero). Ambos acceden a WhatsApp, WhatsApp Publi,
Telegram, Textos y subida de imágenes. Solo Admin administra usuarios, etiquetas,
borrados de biblioteca, auditoría y toma forzada. `operator` se migra a Cajero;
si quedó algún rol experimental `publicist`, se convierte también a Cajero sin
borrar la cuenta. No se crean nuevas cuentas Publicista.

Una sesión controla todo el escritorio a la vez. Un segundo acceso del mismo
usuario no hereda ese control. Usar usuarios personales evita compartir claves.
El cierre de sesión invalida el acceso al portal, no desvincula WhatsApp/Telegram.

## Límites que siguen existiendo

- Quien controla Chromium puede operar todas las funciones de las cuentas web,
  abrir ajustes, cerrar sesiones o copiar contenido. No existe un permiso seguro
  de «solo responder» ni aislamiento entre cajeros dentro de esas cuentas.
- No hay 2FA en el portal por decisión del proyecto. Usar claves únicas y, si se
  desea, una capa externa como Cloudflare Access.
- No se registra el contenido de los mensajes. La auditoría del portal no prueba
  qué persona escribió cada mensaje dentro de WhatsApp/Telegram.
- Un administrador de la VPS/Docker puede leer perfiles y secretos. Los backups
  cifrados protegen el repositorio; el staging y los volúmenes en ejecución no
  están cifrados por esta aplicación. Usar disco cifrado si es requisito.
- Las cuentas pueden exigir reautenticación por decisión del proveedor. Persistir
  perfiles no garantiza sesiones eternas.
- Los límites acotan consumo, pero no reemplazan mitigación de ataques volumétricos
  en el proxy/proveedor. El límite global de login también puede afectar usuarios
  legítimos durante un ataque.
- El sandbox debe verificarse otra vez en la VPS. Si Ubuntu/AppArmor bloquea
  user namespaces, detener la actualización y ajustar una política específica:
  no desactivar AppArmor globalmente ni añadir `--no-sandbox`/`privileged`.
- Es necesaria una restauración de ensayo completa fuera de producción. Ante un
  fallo durante la escritura de volúmenes, el restore no reinicia la app ni
  promete rollback global. Corregir la causa y repetir desde un snapshot íntegro.

## Operación y actualización

No publicar puertos 5432, 5901 o 6081. El único puerto del portal en Hostinger
debe ser `127.0.0.1:8080`, detrás de Nginx con HTTPS. Un proxy adicional requiere
revisar explícitamente la cadena de confianza, no aumentar saltos a ciegas.

`npm audit` solo cubre avisos conocidos de npm; actualizar regularmente también
Chromium, Node, PostgreSQL, Docker y el host. Construir periódicamente con
`docker compose build --pull` y volver a ejecutar las pruebas.

Al arrancar, los archivos con nombre UUID sin registro de biblioteca se conservan
en `.recovered-orphans`, dentro del volumen de medios. Siguen contando en la cuota.
El administrador puede recuperarlos o eliminarlos tras revisarlos; no se deduce
que un archivo es descartable únicamente por su nombre. Las carpetas importadas
y los PDF no se mueven durante esta conciliación.

Ver [guía Hostinger](deploy/hostinger/README.md) para actualizar sin borrar perfiles,
fotos, base de datos o la configuración TLS de los demás proyectos.
