# Optimizaciones del panel compartido

Los diez puntos de la revisión están implementados en el portal Docker. No cambian los perfiles, los roles Admin/Cajero ni el escritorio y portapapeles compartidos. El prototipo Windows conserva su carácter experimental; allí solo se corrigió el formulario de subida.

## Cambios y comprobaciones

| Prioridad | Cambio | Verificación |
| --- | --- | --- |
| 1. Formularios asíncronos | Se captura el formulario antes de `await`; un helper evita envíos simultáneos y restaura el botón incluso si falla la operación. | Subida real desde Chrome, creación de usuario simulada y prueba unitaria de doble envío/error. |
| 2. Pausa de backups | Portal y escritorio vuelven a arrancar cuando termina la captura coherente local, antes de empaquetar, validar, subir, podar y comprobar restic. | Repositorio restic temporal real: el arranque precede al envío; los fallos de captura no generan snapshots. |
| 3. Biblioteca | Carga al abrir el panel, páginas de 50 imágenes, miniaturas WebP de hasta 104 × 104 px, `loading=lazy` y decodificación asíncrona. Los originales siguen disponibles. | API paginada, miniatura autenticada, subida real y navegación de páginas en Chrome. |
| 4. Espacio utilizado | Snapshot compartido de 3 segundos para el contador visible; invalidación después de subir, borrar o recuperar archivos. Peticiones simultáneas comparten el cálculo. | Pruebas de caché, errores e invalidación mientras un cálculo anterior sigue pendiente. La cuota de cada subida sigue recorriendo el volumen sin caché bajo bloqueo PostgreSQL. |
| 5. Estado de ventanas | Un listado nativo para todos los servicios y una consulta de ventana activa. | Test del endpoint: 2 procesos (`wmctrl` y `xprop`) y una lectura del identificador de WhatsApp Publi, frente a hasta 9 procesos antes. |
| 6. Control compartido | El panel consulta el turno cada 2 segundos y lo transmite al iframe mediante mensajes de origen y ventana verificados. El iframe no duplica la consulta. | Chrome: 2 GET de control en una ventana de 5,1 segundos; prueba de rechazo de mensajes ajenos y paso a observación si el estado envejece. |
| 7. Actividad de sesión | Se evita enviar un `UPDATE` cuando `last_seen_at` ya es reciente. Se conserva la condición atómica SQL para peticiones concurrentes. | Cada autenticación sigue haciendo un SELECT actual; tests de sesión reciente/antigua y de revocación. |
| 8. Solicitudes concurrentes | Búsqueda con debounce de 250 ms, cancelación y número de generación; pollers sin solapamiento. | Una respuesta vieja o un error tardío no reemplazan la búsqueda nueva, incluso si la red ignora la cancelación. |
| 9. Actualización del DOM | Listas con clave: se reutilizan filas sin cambios y se reemplazan solo las modificadas. Un único formateador de fechas y selección de servicio sin escrituras repetidas. | Identidad y orden de nodos en pruebas; refrescar la lista real conserva el mismo nodo de imagen. |
| 10. Recursos estáticos | JS/CSS/SVG cargados una vez al arrancar, URL con huella de contenido y ETag; imports propios y noVNC versionados. | Integración: políticas de caché, respuesta condicional 304, versión propagada y autenticación del proveedor. |

Estas comprobaciones no son un benchmark de carga en la VPS. Los tiempos de red, Chromium y los servicios de mensajería dependen del servidor y de las cuentas conectadas.

## Límites de caché y seguridad

- Solo se comparte el cálculo derivado del espacio visible durante 3 segundos. Una importación externa puede tardar ese tiempo en reflejarse en el contador; los archivos importados, PDFs y huérfanos siguen contando para la cuota física real.
- Las miniaturas viven únicamente en memoria: máximo 128 entradas y 8 MiB de contenido, dos decodificaciones simultáneas, cola de hasta 32 y límite de 4 segundos por decodificación. No se crean nuevos archivos persistentes ni se reemplazan originales. La concurrencia y memoria de sharp también están limitadas.
- Sesiones, roles y autorización de eventos de teclado/puntero/portapapeles no se almacenan en caché. El servidor sigue consultando permisos actuales y revocando conexiones.
- El estado comunicado al iframe caduca a los 6 segundos y solo modifica el modo de visualización del cliente; nunca concede permisos del servidor. `/remote` abierto por separado conserva su propio polling autenticado.
- El estado de ventanas deja de consultarse con el documento oculto. El control y sus heartbeats continúan; ocultar el panel no libera silenciosamente el turno. Los navegadores pueden ralentizar temporizadores en segundo plano: si vence el turno real, el servidor rechaza entradas hasta recuperarlo.
- HTML, API, imágenes originales y miniaturas mantienen `Cache-Control: no-store`. Solo los recursos públicos con la versión exacta usan caché pública inmutable de un año. Sin versión se exige revalidación. Los módulos noVNC versionados usan caché privada y sus solicitudes de red requieren autenticación.
- Los cachés son por proceso y se reconstruyen al reiniciar. La aplicación conserva un único proceso de portal; estos cambios no introducen Redis ni réplicas que compitan por el escritorio.

## Reproducir las pruebas

```powershell
npm --prefix app test
$env:TEST_BASE_URL='http://127.0.0.1:8088'
npm --prefix app run test:integration
```

La integración requiere el conjunto local activo y credenciales de desarrollo en `.env`. No se ejecuta contra producción. La CI también ejecuta:

```bash
python3 -m unittest discover -s desktop/tests -v
bash scripts/test-backup-safety.sh
```

La segunda orden necesita Bash, restic y Python 3 y usa datos sintéticos, no los volúmenes reales. Las pruebas manuales adicionales en Chrome verifican noVNC, Admin/Cajero, vista móvil, subida real, formularios, paginación, heartbeat en segundo plano y recuperación del PDF sin cerrar las ventanas de mensajería.

## Incorporar la versión en la VPS

Seguí [la guía de Hostinger](deploy/hostinger/README.md), conservando el `.env` y los volúmenes existentes. Hay que reconstruir portal y escritorio; el comando de actualización completa también ejecuta las migraciones pendientes. No alcanza con reiniciar contenedores antiguos. Recargá el panel después de actualizar para obtener los nuevos módulos.

No hace falta cambiar DNS, certificados ni la configuración de otros sitios en Nginx. Esta implementación y sus pruebas locales no despliegan cambios en la VPS.
