FROM debian:bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive \
    DISPLAY=:1 \
    HOME=/home/browser \
    XDG_RUNTIME_DIR=/tmp/runtime-browser

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        chromium \
        chromium-sandbox \
        dbus-x11 \
        fonts-dejavu-core \
        fonts-liberation \
        netcat-openbsd \
        openbox \
        tigervnc-standalone-server \
        wmctrl \
        x11-xserver-utils \
        xauth \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --create-home --uid 10002 --shell /bin/bash browser \
    && mkdir -p /data/chromium /data/chromium-whatsapp-2 /shared/images /tmp/runtime-browser \
    && chown -R browser:browser /data/chromium /data/chromium-whatsapp-2 /tmp/runtime-browser \
    && chmod 700 /tmp/runtime-browser \
    && sed -i '/<\/applications>/i\  <application class="Chromium">\n    <decor>no</decor>\n    <maximized>yes</maximized>\n  </application>' /etc/xdg/openbox/rc.xml

COPY start-desktop.sh /usr/local/bin/start-desktop.sh
COPY browser-watchdog.sh /usr/local/bin/browser-watchdog.sh
COPY window-api.py /usr/local/bin/window-api.py
RUN chmod 0755 /usr/local/bin/start-desktop.sh /usr/local/bin/browser-watchdog.sh /usr/local/bin/window-api.py

EXPOSE 5901 6081
ENTRYPOINT ["/usr/local/bin/start-desktop.sh"]
