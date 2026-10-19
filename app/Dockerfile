FROM node:24-bookworm-slim

WORKDIR /opt/portal

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund \
    && npm cache clean --force

COPY src ./src
COPY public ./public
COPY docker-entrypoint.sh ./docker-entrypoint.sh

RUN useradd --system --create-home --uid 10001 portal \
    && chmod 0755 /opt/portal/docker-entrypoint.sh \
    && mkdir -p /data/media /tmp/portal-uploads \
    && chown -R portal:portal /opt/portal /data

ENV NODE_ENV=production
USER portal
EXPOSE 3000
ENTRYPOINT ["/opt/portal/docker-entrypoint.sh"]
CMD ["node", "src/server.js"]
