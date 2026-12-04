/**
 * Free-intel transport for one `createBuyerFetch` instance (0.31.0).
 *
 * Only TWZRD's own free endpoints under the resolved `intelBase` are touched:
 * `POST /v1/intel/preflight` and `GET /v1/intel/merchant_card/{wallet}`.
 * Every other request, and any request whose URL is not a string or URL or
 * whose body is not a string, goes straight to the wrapped fetch.
 *
 * - Coalescing. A request identical to one already on the wire (same method,
 *   URL, headers and body) joins it instead of sending a second, if that one
 *   was sent less than `maxJoinMs` ago; an older one is left to the callers
 *   already on it. Each caller keeps its own AbortSignal: an abort or a
 *   deadline rejects that caller only, and the shared request is cancelled
 *   once its last caller has left.
 * - Merchant-card cache. A card that answered 2xx with a JSON object is reused
 *   for `cardTtlMs`, counted from when its request was sent on both the
 *   monotonic and the wall clock, whichever runs out first; at most
 *   `maxCards` entries, oldest dropped first. Only the answer to the newest
 *   request for a card is kept: when a 2xx JSON answer to an older request
 *   arrives late, whatever is kept for that card is dropped and the next read
 *   asks intel again. Nothing else is kept: no 4xx, 5xx or 429, no unreadable
 *   body, no thrown fetch, and never a preflight, so every payment still gets
 *   its own intel decision.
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
  /**
   * Join a request already on the wire only if it was sent less than this
   * long ago, in ms; otherwise send another. Default 2000. createBuyerFetch
   * passes its intelTimeoutMs.
   */
  maxJoinMs?: number;
  /** Monotonic clock in ms, for tests. Default performance.now. */
  now?: () => number;
  /**
   * Wall clock in ms, for tests. Default Date.now. A card or a join is fresh
   * only while both clocks agree: the monotonic one survives a wall-clock
   * step, the wall one counts time the host spent suspended.
   */
  wallNow?: () => number;
};

type Answer = { status: number; statusText: string; headers: [string, string][]; body: Uint8Array | null };

type Flight = {
  key: string;
  promise: Promise<Answer>;
  controller: AbortController;
  waiters: number;
  settled: boolean;
  /** When the request was sent, on the monotonic and the wall clock. */
  startedAt: number;
  startedWall: number;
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

/** A 2xx answer whose body is a JSON object (not an array) small enough to keep. */
function keepable(answer: Answer): boolean {
  if (answer.status < 200 || answer.status > 299 || answer.body === null) return false;
  if (answer.body.byteLength > MAX_CACHED_CARD_BYTES) return false;
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(answer.body));
    return value !== null && typeof value === "object" && !Array.isArray(value);
  } catch {
    return false;
  }
}

export function createIntelFetchCache(base: typeof fetch, options: IntelFetchCacheOptions): typeof fetch {
  const preflightUrl = `${options.intelBase}/v1/intel/preflight`;
  const cardPrefix = `${options.intelBase}/v1/intel/merchant_card/`;
  const ttl = options.cardTtlMs;
  const maxCards = options.maxCards ?? MAX_CACHED_CARDS;
  const maxJoinMs = options.maxJoinMs ?? 2_000;
  const now = options.now ?? (() => performance.now());
  const wallNow = options.wallNow ?? Date.now;
  const flights = new Map<string, Flight>();
  const cards = new Map<string, { sentAt: number; sentWall: number; answer: Answer }>();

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

  /**
   * Keeps a card only from the answer to the newest request for it. A late 2xx
   * JSON answer to an older request (one a newer request replaced, or one whose
   * callers all left) drops what is kept instead: intel may have said something
   * else in between, so the next read asks again. A 4xx, 5xx, 429 or unreadable
   * answer says nothing about the seller and changes nothing kept.
   */
  function settle(flight: Flight, card: boolean, answer: Answer): void {
    const newest = flights.get(flight.key) === flight;
    forget(flight);
    if (!card || !keepable(answer)) return;
    cards.delete(flight.key);
    if (!newest || !(ttl > 0)) return;
    cards.set(flight.key, { sentAt: flight.startedAt, sentWall: flight.startedWall, answer });
    while (cards.size > maxCards) {
      const oldest = cards.keys().next();
      if (oldest.done) break;
      cards.delete(oldest.value);
    }
  }

  function launch(key: string, card: boolean, input: Parameters<typeof fetch>[0], init: RequestInit | undefined): Flight {
    const controller = new AbortController();
    const startedAt = now();
    const startedWall = wallNow();
    const promise = (async (): Promise<Answer> => {
      const response = await base(input, { ...init, signal: controller.signal });
      const body = NO_BODY.has(response.status) ? null : new Uint8Array(await response.arrayBuffer());
      const headers = [...response.headers].filter(([name]) => !WIRE_HEADERS.has(name.toLowerCase()));
      return { status: response.status, statusText: response.statusText, headers, body };
    })();
    const flight: Flight = { key, promise, controller, waiters: 0, settled: false, startedAt, startedWall };
    flights.set(key, flight);
    // Registered before any caller joins, so the card is stored before a caller resumes.
    promise.then(
      (answer) => {
        flight.settled = true;
        settle(flight, card, answer);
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
          if (!leave()) return;
          // A Response the platform will not rebuild rejects this caller instead of hanging it.
          try { resolve(rebuild(answer)); } catch (error) { reject(error); }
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
    const at = now();
    const wall = wallNow();
    // Fresh only while both clocks are under the limit. A negative age (a clock
    // that stepped back) is stale too.
    const within = (sentAt: number, sentWall: number, limit: number): boolean =>
      at - sentAt >= 0 && at - sentAt < limit && wall - sentWall >= 0 && wall - sentWall < limit;
    if (target.card) {
      const hit = cards.get(target.key);
      if (hit && within(hit.sentAt, hit.sentWall, ttl)) return rebuild(hit.answer);
      if (hit) cards.delete(target.key);
    }
    const live = flights.get(target.key);
    const flight = live !== undefined && within(live.startedAt, live.startedWall, maxJoinMs)
      ? live
      : launch(target.key, target.card, input, init);
    return join(flight, signal);
  }) as typeof fetch;
}
