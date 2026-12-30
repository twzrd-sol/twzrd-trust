/** Only fixed messages cross the CLI boundary, even in debug mode. */
export class KeyFileError extends Error {}

/** Check before even probing the filesystem. An inline key must never become a filename. */
export function assertKeyPath(file: string): void {
  const value = file.trim().replace(/^\.[\\/]/, "").trimStart();
  // Reject serialized arrays/objects, bare byte lists and common single-token
  // encodings of seeds and keypairs. A base64 string may itself contain slashes.
  if (
    !value ||
    /[\x00-\x1f]/.test(file) ||
    /^[\[{"']/.test(value) ||
    /^\d+\s*,/.test(value) ||
    /^-----BEGIN /.test(value) ||
    /^(?:0x)?[a-f\d]{64}(?:[a-f\d]{64})?$/i.test(value) ||
    /^(?:[1-9A-HJ-NP-Za-km-z]{32,44}|[1-9A-HJ-NP-Za-km-z]{64,88})$/.test(value) ||
    /^(?:[A-Za-z0-9+/_-]{43}=?|[A-Za-z0-9+/_-]{86}(?:==)?)$/.test(value)
  ) {
    throw new KeyFileError("expected a key file path, never key material");
  }
}
