# SplitPay Gateway
# ================
# The server has zero npm dependencies and uses the SQLite build that ships
# inside Node, so this image is just Node plus three directories — no install
# step, no toolchain, no native rebuild.

FROM node:24-alpine

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8080 \
    SPLITPAY_DB_FILE=/data/splitpay_gateway.sqlite

WORKDIR /app

# package.json is copied for metadata only; there is nothing to npm install.
COPY package.json ./
COPY src ./src
COPY public ./public
# Kept in the image so `docker exec <container> node scripts/backup.mjs` works.
COPY scripts ./scripts

# The official image already has an unprivileged `node` user.
RUN mkdir -p /data && chown -R node:node /app /data

USER node

VOLUME ["/data"]
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT}/healthz" || exit 1

CMD ["node", "src/index.js"]
