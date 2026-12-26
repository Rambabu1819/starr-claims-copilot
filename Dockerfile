# Starr claims copilot. Node 24 (node:sqlite is built in). Runs as a non-root user.
# Build:  docker build -t starr-claims-copilot .
# Run:    docker run --env-file .env -p 8080:8080 -v claims-data:/app/data starr-claims-copilot
FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY scripts/warm_ocr.mjs scripts/warm_ocr.mjs
# Download the public OCR language model at build time so the running container needs no internet
# and sends nothing out. The build fails if the file is missing.
RUN TESSDATA_DIR=/app/tessdata node scripts/warm_ocr.mjs

FROM node:24-bookworm-slim
ENV NODE_ENV=production \
    PORT=8080 \
    DATA_DIR_RUNTIME=/app/data \
    DB_FILE=/app/data/claims.db \
    AUDIT_FILE=/app/data/audit.jsonl \
    OUTBOX_FILE=/app/data/outbox.json \
    HISTORY_FILE=/app/data/history.json \
    OCR_CACHE_DIR=/app/data/ocr \
    TESSDATA_DIR=/app/tessdata \
    REQUIRE_OFFICER_TOKENS=1
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/tessdata ./tessdata
COPY package.json ./
COPY src ./src
COPY public ./public
COPY config ./config
COPY scripts/backup.mjs ./scripts/backup.mjs
# Everything that changes at runtime lives in /app/data: mount a persistent volume there.
RUN mkdir -p /app/data && chown -R node:node /app/data /app/tessdata
USER node
VOLUME ["/app/data"]
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "--disable-warning=ExperimentalWarning", "src/server/server.js"]
