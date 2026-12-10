# syntax=docker/dockerfile:1

# 24.5 is the first Node 24 with OpenSSL 3.5. node:24 can still be 24.0–24.4.
FROM node:24.24.0-slim AS builder
WORKDIR /app
# Same groups as config/tls-groups.cjs. scripts/tls-groups.test.mjs checks the line.
COPY <<'EOF' /etc/twzrd/tls-groups.cjs
"use strict";
const tls = require("node:tls");
tls.DEFAULT_ECDH_CURVE = "X25519MLKEM768:X25519:P-256";
EOF
ENV NODE_OPTIONS="--require /etc/twzrd/tls-groups.cjs"
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json config.example.yaml ./
COPY src ./src
RUN npm run build

FROM node:24.24.0-slim
WORKDIR /app
ENV NODE_ENV=production
ENV KILLSWITCH_HOST=0.0.0.0
ENV NODE_OPTIONS="--require /etc/twzrd/tls-groups.cjs"
COPY --from=builder /etc/twzrd/tls-groups.cjs /etc/twzrd/tls-groups.cjs
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=builder /app/dist ./dist
COPY config.example.yaml ./config.example.yaml
RUN mkdir -p /app/data
EXPOSE 4020
CMD ["node", "dist/index.js", "/app/config.yaml"]
