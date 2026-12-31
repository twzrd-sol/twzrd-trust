import { readFileSync, statSync } from "node:fs";
import { basename } from "node:path";
import { KeyError } from "./keys.js";
import { ResponseError } from "./openrouter.js";
import { QuoteError } from "./quote.js";
import { clean } from "./util.js";

export interface Io {
  out: (text: string) => void;
  err: (text: string) => void;
  stdin: () => string;
  /** Reads the public listing; replaced in tests. */
  getListing?: (url: string) => Promise<unknown>;
  /** Reads OpenRouter's public price page; replaced in tests. */
  getPrices?: (url: string) => Promise<unknown>;
  /** Reads a site's published key file; replaced in tests. */
  getDid?: (host: string) => Promise<unknown>;
  now?: () => number;
}

export class Usage extends Error {}

const MB = 1024 * 1024;
/** A file the user named, or stdin, parsed. A file that is not what it should be is wrong usage. */
export function read<T>(file: string, what: string, maxMb: number, io: Io, parse: (text: string) => T): T {
  let text: string;
  try {
    if (file !== "-" && statSync(file).size > maxMb * MB) throw new Usage(`the ${what} file is larger than ${maxMb} MB`);
    text = file === "-" ? io.stdin() : readFileSync(file, "utf8");
  } catch (e) {
    if (e instanceof Usage) throw e;
    throw new Usage(`cannot read the ${what} file ${file}`);
  }
  try {
    return parse(text);
  } catch (e) {
    if (e instanceof QuoteError || e instanceof ResponseError || e instanceof KeyError) throw new Usage(e.message);
    if (e instanceof SyntaxError) throw new Usage(`the ${what} file is not JSON`);
    throw e;
  }
}

export const fileName = (file: string): string => (file === "-" ? "stdin" : clean(basename(file)));
export const isoTime = (unix: number): string => new Date(unix * 1000).toISOString().replace(".000Z", "Z");

const MARK = { pass: "ok  ", fail: "FAIL", unknown: "?   " };
export interface Report {
  headline: string;
  rows: [string, string][];
  checks: { status: keyof typeof MARK; detail: string }[];
  notes: string[];
  /** What a good result still leaves open. */
  notProved?: string[];
  notChecked: string[];
  sent: string[];
}
export const print = (r: Report): string => [
  r.headline, "",
  ...r.rows.map(([k, t]) => `  ${k.padEnd(9)}${t}`), ...(r.rows.length ? [""] : []),
  ...r.checks.map((c) => `  ${MARK[c.status]}  ${clean(c.detail, 1000)}`),
  ...r.notes.map((n) => `  note  ${n}`), "",
  ...(r.notProved?.length ? [`  Does not prove: ${r.notProved.join("; ")}.`] : []),
  ...(r.notChecked.length ? [`  Not checked: ${r.notChecked.join("; ")}.`] : []),
  `  Sent: ${r.sent.length ? r.sent.join("; ") : "nothing"}.`, "",
].join("\n");

export const EXIT = { pass: 0, fail: 1, incomplete: 3 };
