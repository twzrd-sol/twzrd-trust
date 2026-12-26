export const SOLANA_WALLET_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
export const EVM_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const MAX_PATH_SEGMENT_CHARS = 512;
export function solanaWalletArg(value, field = "wallet") {
    const trimmed = typeof value === "string" ? value.trim() : "";
    if (!SOLANA_WALLET_RE.test(trimmed)) {
        throw new Error(`Refusing: ${field} is not a Solana wallet address (base58, 32-44 chars)`);
    }
    return trimmed;
}
export function payToArg(value, field = "seller_wallet") {
    const trimmed = typeof value === "string" ? value.trim() : "";
    if (!SOLANA_WALLET_RE.test(trimmed) && !EVM_ADDRESS_RE.test(trimmed)) {
        throw new Error(`Refusing: ${field} is not a Solana wallet or EVM address`);
    }
    return trimmed;
}
export function pathSegment(value, field) {
    const refuse = () => {
        throw new Error(`Refusing: ${field} is not a usable path segment (a non-empty string of at most ${MAX_PATH_SEGMENT_CHARS} chars, not "." or "..")`);
    };
    if (typeof value !== "string")
        return refuse();
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > MAX_PATH_SEGMENT_CHARS || trimmed === "." || trimmed === "..")
        return refuse();
    try {
        return encodeURIComponent(trimmed);
    }
    catch {
        return refuse();
    }
}
