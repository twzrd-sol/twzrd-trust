"use strict";

// TLS 1.3 groups for this repo's Node 24.5+ runtimes (OpenSSL 3.5).
// Node 24.0–24.4 are OpenSSL 3.0 and throw on this group name.
// Node applies the list through tls.DEFAULT_ECDH_CURVE. There is no KEM here.
// X25519MLKEM768 is offered first. X25519 and P-256 stay as classical fallbacks.
// Load only from Node 24 images and workflows:
//   node --require ./config/tls-groups.cjs
const tls = require("node:tls");

tls.DEFAULT_ECDH_CURVE = "X25519MLKEM768:X25519:P-256";
