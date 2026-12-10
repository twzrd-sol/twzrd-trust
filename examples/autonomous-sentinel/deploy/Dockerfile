# syntax=docker/dockerfile:1
# twzrd-sentinel in a container. Build from this example's directory:
#
#   docker build -f deploy/Dockerfile -t twzrd-sentinel .
#   docker run --rm -v sentinel-state:/state twzrd-sentinel
#
# It installs @twzrd1111/mandate from npm, so it builds once that package is
# published. As written it runs loopback (no wallet, no network). For live,
# mount a mandate and append: --live --mandate /state/mandate.json
# 24.5 is the first Node 24 with OpenSSL 3.5. node:24 can still be 24.0–24.4.
FROM node:24.24.0-alpine

WORKDIR /app
# Same groups as config/tls-groups.cjs. scripts/tls-groups.test.mjs checks the line.
COPY <<'EOF' /etc/twzrd/tls-groups.cjs
"use strict";
const tls = require("node:tls");
tls.DEFAULT_ECDH_CURVE = "X25519MLKEM768:X25519:P-256";
EOF
ENV NODE_OPTIONS="--require /etc/twzrd/tls-groups.cjs"
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund
COPY sentinel.mjs ./
COPY lib ./lib

RUN mkdir /state && chown node:node /state
USER node
VOLUME /state

# The control API binds 127.0.0.1 inside the container; it is not published.
ENTRYPOINT ["node", "/app/sentinel.mjs", "run", "--dir", "/state"]
CMD ["--interval", "300"]
