/**
 * Free-intel transport for one `createBuyerFetch` instance (0.31.0).
 *
 * Only TWZRD's own free endpoints under the resolved `intelBase` are touched:
 * `POST /v1/intel/preflight` and `GET /v1/intel/merchant_card/{wallet}`.
 * Every other request, and any request whose URL is not a string or URL or
 * whose body is not a string, goes straight to the wrapped fetch.
 *
 * - Coalescing. A request identical to one already on the wire (same method,
 *   URL, headers and body) joins it instead of sending a second. Each caller
 *   keeps its own AbortSignal: an abort or a deadline rejects that caller only,
 *   and the shared request is cancelled once its last caller has left.
 * - Merchant-card cache. A card that answered 2xx with a JSON object is reused
 *   for `cardTtlMs`, at most `maxCards` entries, oldest dropped first. Nothing
 *   else is kept: no 4xx, 5xx or 429, no unreadable body, no thrown fetch, and
 *   never a preflight, so every payment still gets its own intel decision.
 *
 * Nothing here decides anything. A shared or cached answer reaches the same
 * code that reads a fresh one, so outages still refuse (fail-closed) exactly
 * as before.
 */

/** Most merchant cards one instance keeps. */
export const MAX_CACHED_CARDS = 256;
/** A card body larger than this is never kept. */
const MAX_CACHED_CARD_BYTES = 256 * 1024;
/** Statuses whose Response must have a null body. */
const NO_BODY = new Set([204, 205, 304]);
/** Headers that described the wire encoding, not the decoded bytes kept here. */
const WIRE_HEADERS = new Set(["content-encoding", "content-length", "transfer-encoding"]);

export type IntelFetchCacheOptions = {
  /** The resolved intel base, without a trailing slash. */
  intelBase: string;
  /** How long a merchant card is reused, in ms. 0 or less keeps none. */
  cardTtlMs: number;
  /** Most cards kept. Default {@link MAX_CACHED_CARDS}. */
  maxCards?: number;
  /** Clock in ms, for tests. Default Date.now. */
  now?: () => number;
};

type Answer = { status: number; statusText: string; headers: [string, string][]; body: Uint8Array | null };

type Flight = {
  key: string;
  promise: Promise<Answer>;
  controller: AbortController;
  waiters: number;
  settled: boolean;
};

function rebuild(answer: Answer): Response {
  return new Response(answer.body === null ? null : answer.body.slice(), {
    status: answer.status,
    statusText: answer.statusText,
    headers: answer.headers,
  });
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("This operation was aborted", "AbortError");
}

function isJsonObject(body: Uint8Array): boolean {
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(body));
    return value !== null && typeof value === "object";
  } catch {
    return false;
  }
}

export function createIntelFetchCache(base: typeof fetch, options: IntelFetchCacheOptions): typeof fetch {
  const preflightUrl = `${options.intelBase}/v1/intel/preflight`;
  const cardPrefix = `${options.intelBase}/v1/intel/merchant_card/`;
  const ttl = options.cardTtlMs;
  const maxCards = options.maxCards ?? MAX_CACHED_CARDS;
  const now = options.now ?? Date.now;
  const flights = new Map<string, Flight>();
  const cards = new Map<string, { at: number; answer: Answer }>();

  function keyOf(input: Parameters<typeof fetch>[0], init: RequestInit | undefined): { key: string; card: boolean } | undefined {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : undefined;
    if (url === undefined) return undefined;
    const body = init?.body;
    if (body !== undefined && body !== null && typeof body !== "string") return undefined;
    const method = (init?.method ?? "GET").toUpperCase();
    const card = method === "GET" && url.startsWith(cardPrefix);
    if (!card && !(method === "POST" && url === preflightUrl)) return undefined;
    const headers = [...new Headers(init?.headers)];
    return { key: JSON.stringify([method, url, headers, body ?? null]), card };
  }

  function forget(flight: Flight): void {
    if (flights.get(flight.key) === flight) flights.delete(flight.key);
  }

  function remember(key: string, answer: Answer): void {
    if (!(ttl > 0) || answer.status < 200 || answer.status > 299 || answer.body === null) return;
    if (answer.body.byteLength > MAX_CACHED_CARD_BYTES || !isJsonObject(answer.body)) return;
    cards.delete(key);
    cards.set(key, { at: now(), answer });
    while (cards.size > maxCards) {
      const oldest = cards.keys().next();
      if (oldest.done) break;
      cards.delete(oldest.value);
    }
  }

  function launch(key: string, card: boolean, input: Parameters<typeof fetch>[0], init: RequestInit | undefined): Flight {
    const controller = new AbortController();
    const promise = (async (): Promise<Answer> => {
      const response = await base(input, { ...init, signal: controller.signal });
      const body = NO_BODY.has(response.status) ? null : new Uint8Array(await response.arrayBuffer());
      const headers = [...response.headers].filter(([name]) => !WIRE_HEADERS.has(name.toLowerCase()));
      return { status: response.status, statusText: response.statusText, headers, body };
    })();
    const flight: Flight = { key, promise, controller, waiters: 0, settled: false };
    flights.set(key, flight);
    // Registered before any caller joins, so the card is stored before a caller resumes.
    promise.then(
      (answer) => {
        flight.settled = true;
        forget(flight);
        if (card) remember(key, answer);
      },
      () => {
        flight.settled = true;
        forget(flight);
      },
    );
    return flight;
  }

  function join(flight: Flight, signal: AbortSignal | undefined): Promise<Response> {
    flight.waiters++;
    return new Promise<Response>((resolve, reject) => {
      let gone = false;
      const leave = (): boolean => {
        if (gone) return false;
        gone = true;
        flight.waiters--;
        signal?.removeEventListener("abort", onAbort);
        return true;
      };
      function onAbort(): void {
        if (!signal || !leave()) return;
        if (flight.waiters === 0 && !flight.settled) {
          // Nobody is waiting: cancel the request, and let the next caller start a new one.
          forget(flight);
          flight.controller.abort(signal.reason);
        }
        reject(abortReason(signal));
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      flight.promise.then(
        (answer) => {
          if (leave()) resolve(rebuild(answer));
        },
        (error: unknown) => {
          if (leave()) reject(error);
        },
      );
    });
  }

  return (async (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    const target = keyOf(input, init);
    if (!target) return base(input, init);
    const signal = init?.signal ?? undefined;
    if (signal?.aborted) throw abortReason(signal);
    if (target.card) {
      const hit = cards.get(target.key);
      if (hit && now() - hit.at < ttl) return rebuild(hit.answer);
      if (hit) cards.delete(target.key);
    }
    const flight = flights.get(target.key) ?? launch(target.key, target.card, input, init);
    return join(flight, signal);
  }) as typeof fetch;
}
