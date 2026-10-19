#!/bin/bash
set -euo pipefail

mkdir -p /data/chromium /data/chromium-whatsapp-2 /shared/images /tmp/runtime-browser
ln -sfn "/shared/images/Fotos organizadas" "/home/browser/Fotos organizadas"
chown -h browser:browser "/home/browser/Fotos organizadas"
mkdir -p /tmp/.X11-unix
rm -f /tmp/.X1-lock /tmp/.X11-unix/X1
# These Chromium singleton files only identify the previous process/container.
# Removing them after a container restart preserves the actual browser profile.
rm -f /data/chromium/SingletonLock /data/chromium/SingletonSocket /data/chromium/SingletonCookie
rm -f /data/chromium-whatsapp-2/SingletonLock /data/chromium-whatsapp-2/SingletonSocket /data/chromium-whatsapp-2/SingletonCookie
chown -R browser:browser /data/chromium /data/chromium-whatsapp-2 /tmp/runtime-browser
chmod 700 /tmp/runtime-browser
chmod 1777 /tmp/.X11-unix

cleanup() {
  kill "${WINDOW_API_PID:-}" "${WATCHDOG_PID:-}" "${WHATSAPP2_PID:-}" "${CHROMIUM_PID:-}" "${OPENBOX_PID:-}" "${VNC_PID:-}" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

# This VNC listener is deliberately not published by Compose. Only the portal
# container can reach it through the internal remote-desktop network.
runuser -u browser -- env HOME=/home/browser XDG_RUNTIME_DIR=/tmp/runtime-browser \
  Xvnc :1 -geometry 1440x900 -depth 24 -rfbport 5901 -SecurityTypes None -localhost no &
VNC_PID=$!
echo "$VNC_PID" > /tmp/vnc.pid

for _ in $(seq 1 30); do
  nc -z 127.0.0.1 5901 && break
  sleep 1
done
nc -z 127.0.0.1 5901

runuser -u browser -- env DISPLAY=:1 HOME=/home/browser XDG_RUNTIME_DIR=/tmp/runtime-browser openbox-session &
OPENBOX_PID=$!
echo "$OPENBOX_PID" > /tmp/openbox.pid

# The primary Chromium user-data directory is a named persistent volume. It is
# the browser identity used by WhatsApp 1, Telegram, and the comments PDF.
# Chromium runs as the unprivileged browser user. Docker Desktop and the target
# VPS profile deny the nested PID/network namespaces required by Chromium's
# sandbox; keep Docker as the outer isolation boundary rather than granting the
# broad SYS_ADMIN capability solely to satisfy that inner sandbox.
runuser -u browser -- env DISPLAY=:1 HOME=/home/browser XDG_RUNTIME_DIR=/tmp/runtime-browser \
  chromium \
    --user-data-dir=/data/chromium \
    --no-sandbox \
    --no-first-run \
    --no-default-browser-check \
    --disable-dev-shm-usage \
    --disable-gpu \
    --window-position=0,0 \
    --window-size=1440,900 \
    --start-maximized \
    --app=https://web.whatsapp.com/ &
CHROMIUM_PID=$!
echo "$CHROMIUM_PID" > /tmp/chromium.pid

# Wait until WhatsApp 1 has created its first window before identifying the
# window that belongs to the independent WhatsApp 2 process.
for _ in $(seq 1 30); do
  wmctrl -lx 2>/dev/null | grep -qi chromium && break
  sleep 1
done
wmctrl -lx 2>/dev/null | grep -qi chromium

# WhatsApp 2 must run in a separate Chromium process and user-data directory.
# Capture every existing Chromium window before starting it; the first new
# window is then a stable identifier even though both WhatsApp titles match.
wmctrl -lx 2>/dev/null | awk 'tolower($0) ~ /chromium/ { print $1 }' > /tmp/chromium-windows-before-2
runuser -u browser -- env DISPLAY=:1 HOME=/home/browser XDG_RUNTIME_DIR=/tmp/runtime-browser \
  chromium \
    --user-data-dir=/data/chromium-whatsapp-2 \
    --no-sandbox \
    --no-first-run \
    --no-default-browser-check \
    --disable-dev-shm-usage \
    --disable-gpu \
    --window-position=0,0 \
    --window-size=1440,900 \
    --start-maximized \
    --app=https://web.whatsapp.com/ \
    >/tmp/whatsapp2-launch.log 2>&1 &
WHATSAPP2_PID=$!
echo "$WHATSAPP2_PID" > /tmp/chromium-whatsapp2.pid

: > /tmp/whatsapp2.window
for _ in $(seq 1 60); do
  while read -r window_id; do
    if [ -n "$window_id" ] && ! grep -qx "$window_id" /tmp/chromium-windows-before-2; then
      echo "$window_id" > /tmp/whatsapp2.window
      break 2
    fi
  done <<EOF
$(wmctrl -lx 2>/dev/null | awk 'tolower($0) ~ /chromium/ { print $1 }')
EOF
  sleep 1
done
if [ ! -s /tmp/whatsapp2.window ]; then
  echo "WhatsApp 2 window did not become available" >&2
  exit 1
fi

# Telegram joins the primary process and persistent profile as another
# app-mode window.
runuser -u browser -- env DISPLAY=:1 HOME=/home/browser XDG_RUNTIME_DIR=/tmp/runtime-browser \
  chromium --user-data-dir=/data/chromium --no-sandbox --app=https://web.telegram.org/ \
  >/tmp/telegram-launch.log 2>&1 &

# The shared comments PDF opens as a third app-mode Chromium window. Because it
# lives in the same X11 session as the messaging services, text copied from the
# PDF remains available when the operator switches back and presses Ctrl+V.
TEXTOS_PDF=/shared/images/documentos/TEXTOS.pdf
if [ -r "$TEXTOS_PDF" ]; then
  runuser -u browser -- env DISPLAY=:1 HOME=/home/browser XDG_RUNTIME_DIR=/tmp/runtime-browser \
    chromium --user-data-dir=/data/chromium --no-sandbox --app="file://$TEXTOS_PDF" \
    >/tmp/textos-launch.log 2>&1 &
else
  echo "Textos PDF not found at $TEXTOS_PDF; the Textos service will remain unavailable" >&2
fi

runuser -u browser -- env DISPLAY=:1 HOME=/home/browser XDG_RUNTIME_DIR=/tmp/runtime-browser \
  /usr/local/bin/browser-watchdog.sh &
WATCHDOG_PID=$!
echo "$WATCHDOG_PID" > /tmp/watchdog.pid

runuser -u browser -- env DISPLAY=:1 HOME=/home/browser XDG_RUNTIME_DIR=/tmp/runtime-browser \
  DESKTOP_CONTROL_TOKEN="${DESKTOP_CONTROL_TOKEN:?DESKTOP_CONTROL_TOKEN is required}" \
  DESKTOP_CONTROL_PORT="${DESKTOP_CONTROL_PORT:-6081}" \
  /usr/local/bin/window-api.py &
WINDOW_API_PID=$!
echo "$WINDOW_API_PID" > /tmp/window-api.pid

# A closed Chromium, VNC server, or window manager is a failed desktop. Let
# Docker's restart policy recreate it while retaining the browser profile.
wait -n "$VNC_PID" "$OPENBOX_PID" "$CHROMIUM_PID" "$WHATSAPP2_PID" "$WATCHDOG_PID" "$WINDOW_API_PID"
