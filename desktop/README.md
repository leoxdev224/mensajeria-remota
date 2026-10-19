# Sandbox de Chromium

Los dos procesos de Chromium usan perfiles persistentes separados, el mismo X11
y usuario UID 10002. El portapapeles del PDF funciona entre las cuatro ventanas.

`--disable-setuid-sandbox` desactiva solamente el método setuid; queda activo el
sandbox de namespaces/seccomp de Chromium. No se usa `--no-sandbox`.

`chromium-seccomp.json` deriva del perfil publicado por Microsoft Playwright,
basado en el perfil Docker/Moby (Apache-2.0). Fuentes:

- [Documentación Docker de Playwright](https://playwright.dev/docs/docker)
- [Perfil original](https://github.com/microsoft/playwright/blob/main/utils/docker/seccomp_profile.json)
- [Licencia Playwright](https://github.com/microsoft/playwright/blob/main/LICENSE)

Se incluye una copia de Apache-2.0 y sus atribuciones en `LICENSE.seccomp`.

El perfil permite clone/setns/unshare para crear namespaces y añade `chroot`,
necesario en el sandbox actual de Chromium. No se añade la capacidad externa
SYS_CHROOT ni SYS_ADMIN; el proceso puede adquirir privilegios solo dentro de
su nuevo user namespace. El resto sigue el allowlist del archivo, no seccomp
unconfined. El bootstrap necesita capacidades acotadas para preparar dueños de
volúmenes y cambiar de UID; los renderers no conservan esas capacidades.

Comprobación en Linux (sin imprimir entorno ni secretos):

```bash
docker compose exec -T desktop sh -c '
  for file in /proc/[0-9]*/cmdline; do
    command=$(tr "\000" " " < "$file" 2>/dev/null || true)
    case "$command" in /usr/lib/chromium/chromium*--type=renderer*)
      process=${file%/cmdline}
      grep -E "^(NSpid|CapEff|NoNewPrivs|Seccomp|Seccomp_filters):" "$process/status"
    ;; esac
  done'
```

Se espera UID no root, `CapEff: 0000000000000000`, `NoNewPrivs: 1`,
`Seccomp: 2` y varios IDs en `NSpid` (namespaces anidados). Revisá también que
las líneas de comando no incluyan `--no-sandbox`. La existencia del flag
`--disable-setuid-sandbox` por sí sola no demuestra que el sandbox esté activo.

Si en la VPS falla con «Failed to move to new namespace», «Operation not
permitted» o una denegación AppArmor, consultá los logs del host y ajustá una
política específica para este contenedor. No desactives protecciones globales
ni agregues un fallback inseguro. Esta compatibilidad depende del host real.
