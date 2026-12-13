# Brigitte — your own bridge server for iOS 6 apps (Twitter 5.0.3, Facebook 11.0, Messenger 2.7.2) — leo vza
# Build & run:  docker compose up -d --build     then open  http://<your machine's IP>:8484/brigitte
FROM node:22-bookworm-slim
ENV NODE_ENV=production \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    BRIGITTE_SELFHOST=1 PORT=8484 DATA_DIR=/data \
    ENGINE_MEM_MB=900 ENGINE_MAX=3
WORKDIR /app
# engines: dependencies (Playwright) then Chromium with its system libraries
COPY engine/package.json engine/package-lock.json /app/engine/
RUN cd /app/engine && npm ci --omit=dev --omit=optional --no-audit --no-fund \
 && npx playwright install --with-deps chromium \
 && rm -rf /root/.npm /var/lib/apt/lists/*
COPY . /app/
RUN ln -sfn /app/engine/node_modules /app/fbengine/node_modules \
 && chmod +x /app/docker-entrypoint.sh && mkdir -p /data && chown -R node:node /data
USER node
VOLUME /data
EXPOSE 8484
HEALTHCHECK --interval=60s --timeout=5s --start-period=90s CMD node -e "require('http').get('http://127.0.0.1:8484/brigitte/healthz',r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"
ENTRYPOINT ["/app/docker-entrypoint.sh"]
