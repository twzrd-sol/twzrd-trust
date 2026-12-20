import { CLIENT_VERSION } from "./version.js";

export type IntelHeaderConfig = {
  identifyingHeaders: boolean;
  attribution?: { integration: string; runId: string };
};

function clientTag(): string {
  return `twzrd-x402-gate/${CLIENT_VERSION}`;
}

/**
 * Headers for POST /v1/intel/preflight.
 * Identifying client/caller tags are off by default. `identifyingHeaders: true`
 * stamps Client/Caller; `attribution` is a separate opt-in. This is data
 * minimization, not anonymity: Intel can still record client IP and metadata.
 */
export function intelPreflightHeaders(cfg: IntelHeaderConfig): Record<string, string> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  const tag = clientTag();
  if (cfg.identifyingHeaders) {
    headers["X-TWZRD-Client"] = tag;
    headers["X-Twzrd-Caller"] = tag;
  }
  if (cfg.attribution) {
    headers["X-TWZRD-Integration"] = cfg.attribution.integration;
    headers["X-TWZRD-Run-Id"] = cfg.attribution.runId;
    headers["X-Twzrd-Caller"] = `${cfg.attribution.integration}@${CLIENT_VERSION}`;
  }
  return headers;
}

/**
 * Headers for paid GET /v1/intel/trust and /v1/intel/quick.
 * Integration/Run-Id stay preflight-only. Identifying tags follow the same
 * opt-in as preflight; attribution still narrows X-Twzrd-Caller.
 */
export function intelReceiptHeaders(cfg: IntelHeaderConfig): Record<string, string> {
  const headers: Record<string, string> = { accept: "application/json" };
  const tag = clientTag();
  if (cfg.identifyingHeaders) {
    headers["X-TWZRD-Client"] = tag;
    headers["X-Twzrd-Caller"] = tag;
  }
  if (cfg.attribution) {
    headers["X-Twzrd-Caller"] = `${cfg.attribution.integration}@${CLIENT_VERSION}`;
  }
  return headers;
}
