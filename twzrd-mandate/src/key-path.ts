import fs from "node:fs";
import path from "node:path";
import { b58decode } from "twzrd-log-verifier";

/** Only fixed messages cross the CLI boundary, even in debug mode. */
export class KeyFileError extends Error {}

const BASE64_LENGTHS = [43, 44, 86, 88];

// Bound decoding to single seed/keypair tokens. A slash alone does not distinguish
// a path from base64, so require a canonical encoding in one alphabet.
function encodedKey(value: string): boolean {
  if (/^(?:0x)?[a-f\d]{64}(?:[a-f\d]{64})?$/i.test(value)) return true;
  if (/^[1-9A-HJ-NP-Za-km-z]{32,88}$/.test(value)) {
    const size = b58decode(value).length;
    if (size === 32 || size === 64) return true;
  }
  if (!BASE64_LENGTHS.includes(value.length)) return false;
  const bytes = Buffer.from(value, "base64");
  if (bytes.length !== 32 && bytes.length !== 64) return false;
  const standard = bytes.toString("base64");
  const url = standard.replaceAll("+", "-").replaceAll("/", "_");
  return [standard, url].some((text) => value === text || value === text.replace(/=+$/, ""));
}

// A caller can resolve a standard base64 token against a directory before
// handing it to us. An interior slash then puts only a fragment in basename().
function resolvedBase64(value: string): boolean {
  const normalized = process.platform === "win32" ? value.replaceAll("\\", "/") : value;
  return BASE64_LENGTHS.some((length) => {
    if (normalized.at(-length - 1) !== "/") return false;
    const suffix = normalized.slice(-length);
    return suffix.includes("/") && encodedKey(suffix);
  });
}

// ENOENT at a missing parent can mask an invalid component farther down
// the path. Check the names before creating directories or a sibling key.
export function assertFileName(file: string): void {
  const parts = file.split(process.platform === "win32" ? /[\\/]/ : "/");
  const leaf = parts.at(-1);
  if (!leaf || leaf === "." || leaf === ".." || parts.some((name) =>
    (process.platform === "linux" ? Buffer.byteLength(name) : name.length) > 255)) {
    throw new KeyFileError("expected a valid file path");
  }
}

/** Check before probing the filesystem. Never interpret serialized keys as filenames. */
export function assertKeyPath(file: string): void {
  if (typeof file !== "string") throw new KeyFileError("expected a key file path, never key material");
  const value = file.trim();
  // Callers may have resolved an inline argument against their cwd.
  const serialized = value.split(/[\\/]/).some((part) => /^\s*(?:\[\s*\d|\{\s*"|\d+\s*,)/.test(part));
  const leaf = path.basename(value).trimStart();
  if (
    !value || /[\x00-\x1f]/.test(file) || file.endsWith(path.sep) ||
    serialized || /^[\[{"']/.test(leaf) || leaf.startsWith("-----BEGIN ") ||
    encodedKey(value) || (value !== leaf && (encodedKey(leaf) || resolvedBase64(value)))
  ) {
    throw new KeyFileError("expected a key file path, never key material");
  }
  assertFileName(file);
}

// Resolve existing ancestors too: two names for a directory can point at the
// same file before that file exists. Never propagate a filesystem diagnostic.
function destination(file: string, forWrite = true) {
  assertFileName(file);
  try {
    let current = path.resolve(file);
    const missing: string[] = [];
    while (!fs.lstatSync(current, { throwIfNoEntry: false })) {
      const parent = path.dirname(current);
      if (parent === current) throw new KeyFileError("unavailable filesystem root");
      missing.push(path.basename(current));
      current = parent;
    }
    const stat = fs.statSync(current, { bigint: true });
    if (missing.length) {
      if (!stat.isDirectory()) throw new KeyFileError("invalid parent directory");
      if (forWrite) fs.accessSync(current, fs.constants.W_OK | fs.constants.X_OK);
    }
    return {
      name: path.join(fs.realpathSync(current), ...missing.reverse()),
      id: missing.length ? null : `${stat.dev}:${stat.ino}`,
    };
  } catch {
    throw new KeyFileError("cannot resolve file location; check the paths and permissions");
  }
}

type Location = ReturnType<typeof destination>;

function sameFile(a: Location, b: Location): boolean {
  return a.name === b.name || (a.id !== null && a.id === b.id);
}

/** Never feed a key file to another parser or the JavaScript module loader. */
export function checkKeyInputs(key: string | undefined, ...inputs: Array<string | undefined>): void {
  if (key === undefined) return;
  const source = destination(key, false);
  for (const input of inputs) {
    if (input !== undefined && sameFile(source, destination(input, false))) {
      throw new KeyFileError("keep the key separate from other input files");
    }
  }
}

/** Refuse key/output collisions, including links and paths nested under a future file. */
export function checkFileLayout(out: string, keys: string[], stateFiles: string[] = []): { sharedKey: boolean } {
  let sharedKey = false;
  const files = [out, ...keys].map((file) => destination(file));
  // The operator need not have write access to the eventual runtime's state.
  const state = stateFiles.map((file) => destination(file, false));
  for (const [i, a] of files.entries()) {
    for (const b of [...files.slice(i + 1), ...state]) {
      const same = sameFile(a, b);
      const nested = a.name.startsWith(b.name + path.sep) || b.name.startsWith(a.name + path.sep);
      if (!same && !nested) continue;
      if (state.includes(b)) throw new KeyFileError("keep key files and the mandate separate from runtime state files");
      if (i === 0) throw new KeyFileError("output must be separate from key files");
      if (nested) throw new KeyFileError("a key file cannot also be a directory");
      // A session may explicitly name the same key in both roles.
      sharedKey = true;
    }
  }
  return { sharedKey };
}
