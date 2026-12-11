import tls from "node:tls";

/**
 * TLS 1.3 groups for outbound HTTPS from this package.
 *
 * X25519MLKEM768 is offered first. X25519 and P-256 stay, because some peers
 * this process still calls reject a hybrid-only hello.
 *
 * The leading `?` tells OpenSSL to skip a group it does not know. Node 18,
 * Node 20, and Node 24.0–24.4 link OpenSSL 3.0, which has no ML-KEM. Without
 * the `?`, that name throws when the handshake starts and no ClientHello is
 * sent. There is no KEM in this file.
 */
export const HYBRID_TLS_GROUPS = "?X25519MLKEM768:X25519:P-256";

/** Point Node's default TLS 1.3 group list at {@link HYBRID_TLS_GROUPS}. */
export function preferHybridTlsGroups(): void {
  tls.DEFAULT_ECDH_CURVE = HYBRID_TLS_GROUPS;
}
