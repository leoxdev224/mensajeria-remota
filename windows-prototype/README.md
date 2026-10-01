# Prototipo nativo para Windows

Prueba técnica separada del MVP Docker. Ejecuta Chrome Headless directamente en Windows, conserva un perfil en disco y transmite solamente la página activa mediante Chrome DevTools Protocol. No captura ni expone el escritorio de Windows.

## Alcance

- WhatsApp Web y Telegram Web en dos páginas del mismo navegador/perfil.
- Perfil persistente entre reinicios controlados de Chrome.
- Captura JPEG por WebSocket y entrada de mouse, teclado, rueda y pegado.
- Biblioteca local de imágenes e intercepción del selector de archivos.
- Healthcheck y marcador visible para comprobar reutilización del perfil.
- Escucha exclusivamente en `127.0.0.1`.

Este prototipo **no tiene autenticación** y no debe publicarse en Internet. Su objetivo es validar compatibilidad, persistencia y calidad antes de integrar este Browser Host con el portal seguro existente.

## Ejecutar

```powershell
cd C:\Users\leone\Desktop\mensajeria-remota\windows-prototype
npm install
npm start
```

También podés ejecutar `./start.ps1`; instala las dependencias si todavía no existen y luego inicia el host.

Abrí `http://127.0.0.1:8090`. La primera ejecución descarga Chrome for Testing compatible con Puppeteer. Los datos privados se guardan bajo `windows-prototype/data/`, ruta excluida de Git.

## Prueba de persistencia

1. Autenticá los servicios mediante sus QR.
2. Anotá el identificador de **Perfil persistente**.
3. Usá **Reiniciar Chrome** y confirmá que el identificador no cambia.
4. Cerrá el proceso con `Ctrl+C`, volvé a ejecutar `npm start` y verificá que las sesiones continúen.
5. Después de validar reinicios normales, probá reiniciar Windows.

Para adjuntar, subí una imagen, presioná **Preparar adjunto** y, dentro del servicio activo, abrí inmediatamente su selector de imagen.

## Verificación automática

```powershell
npm run check
npm test
npm run test:integration
npm audit --omit=dev
```

La integración inicia una segunda instancia aislada en `127.0.0.1:8091`, usa un perfil temporal y comprueba transmisión JPEG por WebSocket, cambio de servicio, validación de imágenes, protección de origen y reutilización del perfil tras reiniciar Chrome. No abre ni modifica las cuentas reales.
