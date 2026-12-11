# TLS group triage

Measured 10 December 2026 from Node 22.24.0 / OpenSSL 3.5.10. A hello that offers only `X25519MLKEM768` either completes or is rejected. The same client then offers only X25519.

CI, publish jobs, and the two Node images already offer `X25519MLKEM768:X25519:P-256` (`config/tls-groups.cjs`). Those jobs stay on that list. `github.com` and `ghcr.io` reject a hybrid-only hello, and publish and image jobs still talk to them. `registry.npmjs.org` accepts the hybrid and also still accepts X25519.

The published `twzrd-x402-gate` package offers `?X25519MLKEM768:X25519:P-256`. The `?` drops the hybrid name on OpenSSL 3.0 (Node 18, 20, and Node 24.0–24.4) instead of aborting the handshake. X25519 and P-256 stay on every leg below.

| Host | Hybrid-only hello | X25519-only hello | Why the classical groups stay |
|---|---|---|---|
| `intel.twzrd.xyz` | completes | TLS 1.3 X25519 | Buyers on older Node still call it |
| `outbid.sh`, `reader.outbid.sh` | completes | TLS 1.3 X25519 | Same |
| `twzrd.xyz` | completes | TLS 1.3 X25519 | Same |
| `registry.npmjs.org` | completes | TLS 1.3 X25519 | Publish jobs also reach hosts that reject the hybrid |
| `interchange.puc.texas.gov`, `www.puc.texas.gov`, `www.ercot.com` | completes | TLS 1.3 X25519 | The filing client is not in this repo |
| `github.com`, `ghcr.io` | rejected | TLS 1.3 X25519 | CI and image push |
| `mis.ercot.com` | rejected | TLS 1.2 X25519 | Not a host this repo calls |

P-256 also completes on `intel.twzrd.xyz`, `outbid.sh`, `reader.outbid.sh`, `twzrd.xyz`, `github.com`, `ghcr.io`, and `registry.npmjs.org`. It is not removed.

Ed25519 signatures, certificates, npm provenance, and SSH are unchanged. There is no SSH config in this repo. Re-test the rows above before dropping a classical group from a job that calls that host.
