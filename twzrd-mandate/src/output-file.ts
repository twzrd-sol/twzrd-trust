import fs from "node:fs";
import { KeyFileError } from "./key-path.js";

// Even an output that isn't one of the specified key paths may hold another
// Solana key. Never open with O_TRUNC: inspect the same descriptor we write.
function checkOutput(fd: number): void {
  const stat = fs.fstatSync(fd);
  if (!stat.isFile() || stat.nlink !== 1) throw new KeyFileError("output must be a regular file with a single link");
  if (stat.size === 0) return;
  const prefix = Buffer.alloc(Math.min(4096, stat.size));
  const n = fs.readSync(fd, prefix, 0, prefix.length, 0);
  const text = prefix.toString("utf8", 0, n).trimStart();
  if (!text || text.startsWith("[")) throw new KeyFileError("refusing to replace a possible key file");
}

const { O_RDWR, O_CREAT, O_NOFOLLOW, O_NONBLOCK } = fs.constants;

/** Read only a short runtime marker before considering it for removal. */
export function readMarker(file: string): string | null {
  try {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 80) throw new Error();
      const buf = Buffer.alloc(stat.size);
      if (fs.readSync(fd, buf, 0, buf.length, 0) !== buf.length) throw new Error();
      return buf.toString("utf8").trim();
    } finally {
      fs.closeSync(fd);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new KeyFileError("cannot safely read runtime state marker");
  }
}

function openOutput(file: string, create: boolean, mode: number): number | undefined {
  try {
    return fs.openSync(file, O_RDWR | O_NOFOLLOW | O_NONBLOCK | (create ? O_CREAT : 0), mode);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (!create && code === "ENOENT") return undefined;
    if (code === "ELOOP") throw new KeyFileError(`refusing to write ${file}: it is a symbolic link`);
    throw new KeyFileError("cannot open output file");
  }
}

/** Check an existing destination before creating keys or contacting an upstream. */
export function checkExistingOutput(file: string): void {
  const fd = openOutput(file, false, 0);
  if (fd === undefined) return;
  try {
    checkOutput(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export function replaceOutput(file: string, content: string, mode: number): void {
  const fd = openOutput(file, true, mode);
  if (fd === undefined) throw new KeyFileError("cannot open output file");
  try {
    checkOutput(fd);
    if (mode === 0o600) fs.fchmodSync(fd, mode);
    // The check used a positional read, so this descriptor is still at offset
    // zero. Trim any stale tail only after the replacement has been written.
    fs.writeFileSync(fd, content);
    fs.ftruncateSync(fd, Buffer.byteLength(content));
  } finally {
    fs.closeSync(fd);
  }
}
