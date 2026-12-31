export class NetError extends Error {}

const MAX_BYTES = 8 * 1024 * 1024;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Host only: an RPC URL often carries an API key in its path or query. */
export const hostOf = (url: string): string => new URL(url).host;

/** https anywhere, http only to this machine. */
export function allowedUrl(url: string): boolean {
  try {
    const u = new URL(url);
    if (u.username !== "" || u.password !== "") return false;
    return u.protocol === "https:" || (u.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname));
  } catch {
    return false;
  }
}

async function readCapped(res: Response): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (res.body === null) return "";
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new NetError("the answer is too large");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** JSON over HTTP: no redirects, a time and size limit, two retries when the server is busy. */
export async function getJson(url: string, body?: unknown, retryMs = 1000, timeoutMs = 15_000): Promise<unknown> {
  const host = hostOf(url);
  for (let attempt = 0; ; attempt++) {
    let why: string;
    try {
      const res = await fetch(url, {
        ...(body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.ok) {
        const text = await readCapped(res);
        try {
          return JSON.parse(text);
        } catch {
          throw new NetError(`${host} did not answer with JSON`);
        }
      }
      await res.body?.cancel().catch(() => undefined);
      why = `${host} answered HTTP ${res.status}`;
      if (res.status !== 429 && res.status < 500) throw new NetError(why);
    } catch (e) {
      if (e instanceof NetError) throw e;
      why = e instanceof Error && e.name === "TimeoutError" ? `${host} did not answer in time` : `${host} could not be reached`;
    }
    if (attempt === 2) throw new NetError(why);
    await sleep(retryMs * (attempt + 1));
  }
}
