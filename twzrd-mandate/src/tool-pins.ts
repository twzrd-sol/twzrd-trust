/**
 * MCP tool pinning: the operator approves each MCP tool's definition once,
 * by hash, and the proxy forwards only tools whose definition still matches.
 *
 * Three parts live here, none of which touches the network:
 *
 *   the hash surface   which members of a tool are pinned, and how they hash;
 *   the pin file       twzrd.mcp-tool-pins.v1, signed like a mandate and bound
 *                      to one mandate and one upstream;
 *   the gate           per-session state the MCP proxy consults on initialize,
 *                      tools/list, notifications/tools/list_changed and tools/call.
 *
 * See docs/MCP-TOOL-PINS-SPEC.md. A pin proves a tool *says* the same thing as
 * when it was approved. It does not prove the tool *does* the same thing.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { canonicalJson } from "twzrd-x402-gate";
import { type MandateKey, decodePublicKey, verifySignature } from "./keys.js";
import { CLOCK_SKEW_MS, type Mandate, parseUtcSecond } from "./schema.js";

export const TOOL_PINS_SCHEMA = "twzrd.mcp-tool-pins.v1";
export const TOOL_PINS_SIGNING_DOMAIN = "TWZRD:MCP_TOOL_PINS_V1\n";
export const TOOL_PIN_DOMAIN = "TWZRD:MCP_TOOL_PIN_V1\n";
export const SERVER_INSTRUCTIONS_DOMAIN = "TWZRD:MCP_SERVER_INSTRUCTIONS_V1\n";
export const SERVER_INFO_DOMAIN = "TWZRD:MCP_SERVER_INFO_V1\n";
export const TOOL_HASH_PREFIX = "mtp1:";
export const INSTRUCTIONS_HASH_PREFIX = "msi1:";
export const SERVER_INFO_HASH_PREFIX = "msv1:";
/** The published MCP protocol versions. initialize is refused for any other, with pins on. */
export const MCP_PROTOCOL_VERSIONS: readonly string[] = ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"];
/** What the client sees as serverInfo when the upstream's differs from the pin (non-strict). */
export const WITHHELD_SERVER_INFO = { name: "mcp-upstream", version: "0" } as const;

/** The members of an MCP tool that are pinned and forwarded. Nothing else on a tool leaves the proxy. */
export const TOOL_PIN_MEMBERS = ["name", "title", "description", "inputSchema", "outputSchema", "annotations", "icons"] as const;
/** Keys refused anywhere inside a pinned tool, so a rebuilt object can never reach a prototype. */
export const FORBIDDEN_PIN_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);
/** A tool name the allow-list can name: "mcp:" + name must fit the mandate's tool pattern (printable ASCII, 200 at most). */
export const PIN_TOOL_NAME_RE = /^[\x21-\x7e]{1,196}$/;
const MAX_PIN_DEPTH = 64;
/** Distinct listing refusals recorded per gate before one summary line and silence. */
export const MAX_LISTING_RECORDS = 256;
const fold = (key: string): string => key.normalize("NFKC").toLowerCase();
/** How long a gated listing vouches for a tools/call before the gate lists again. */
export const LISTING_MAX_AGE_MS = 60_000;
const TOOL_HASH_RE = /^mtp1:[0-9a-f]{64}$/;
const INSTRUCTIONS_HASH_RE = /^msi1:[0-9a-f]{64}$/;
const SERVER_INFO_HASH_RE = /^msv1:[0-9a-f]{64}$/;

export type PinRefusalCode =
  | "mcp_tool_pins_invalid"
  | "mcp_tool_unpinned"
  | "mcp_tool_pin_mismatch"
  | "mcp_tool_unhashable"
  | "mcp_tools_list_duplicate_name"
  | "mcp_tools_list_changed"
  | "mcp_tools_list_unreadable"
  | "mcp_batch_refused"
  | "mcp_server_instructions_changed"
  | "mcp_server_info_changed"
  | "mcp_protocol_version_refused"
  | "mcp_prompts_resources_denied";

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function sha256Hex(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

class UnhashableError extends Error {}

/**
 * Server capabilities as forwarded with pins on: the members MCP defines, each
 * rebuilt from its known boolean flags. `experimental` and anything else are
 * dropped, so no upstream text rides along in initialize.
 */
const CAPABILITY_FLAGS: Record<string, readonly string[]> = {
  tools: ["listChanged"],
  prompts: ["listChanged"],
  resources: ["subscribe", "listChanged"],
  logging: [],
  completions: [],
};
export function capabilitiesOf(value: Record<string, unknown>): Record<string, unknown> {
  const out = Object.create(null) as Record<string, unknown>;
  for (const [name, flags] of Object.entries(CAPABILITY_FLAGS)) {
    const member = Object.prototype.hasOwnProperty.call(value, name) ? value[name] : undefined;
    if (!isObject(member)) continue;
    const kept = Object.create(null) as Record<string, unknown>;
    for (const flag of flags) if (typeof member[flag] === "boolean") kept[flag] = member[flag];
    out[name] = kept;
  }
  return out;
}

/**
 * A deep copy of one JSON value, rebuilt from scratch: objects get a null
 * prototype, null members are dropped (canonical JSON omits them, so the copy
 * forwards exactly what was hashed), and anything canonical JSON cannot carry
 * (a null array element, a non-finite number), a forbidden key, or nesting
 * past 64 levels is refused.
 */
function rebuild(value: unknown, depth: number): unknown {
  if (depth > MAX_PIN_DEPTH) throw new UnhashableError("nested more than 64 levels deep");
  if (value === null || value === undefined) throw new UnhashableError("a null array element");
  if (typeof value === "string") {
    if (/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(value)) throw new UnhashableError("a lone surrogate in a string");
    return value;
  }
  if (typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new UnhashableError("a number that is not finite");
    return value;
  }
  if (Array.isArray(value)) return value.map((item) => rebuild(item, depth + 1));
  if (isObject(value)) {
    const out = Object.create(null) as Record<string, unknown>;
    const folded = new Set<string>();
    for (const key of Object.keys(value)) {
      // Two keys that differ only in case (or NFKC form) could be read as one by a case-insensitive decoder.
      const fold = key.normalize("NFKC").toLowerCase();
      if (folded.has(fold)) throw new UnhashableError("two keys that differ only in case");
      folded.add(fold);
      if (FORBIDDEN_PIN_KEYS.has(key)) throw new UnhashableError(`the key "${key}"`);
      if (/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(key)) throw new UnhashableError("a lone surrogate in a key");
      const member = value[key];
      if (member === null || member === undefined) continue;
      out[key] = rebuild(member, depth + 1);
    }
    return out;
  }
  throw new UnhashableError(`a value of type ${typeof value}`);
}

export type ToolPinResult =
  | { ok: true; name: string; pin: Record<string, unknown>; hash: string }
  | { ok: false; name: string | null; reason: string };

/**
 * The pin object of one upstream tool (the pinned members, rebuilt) and its
 * hash. Never throws: a tool that cannot be hashed is a value, so a caller
 * cannot mistake an exception for a pass.
 */
export function toolPinObject(tool: unknown): ToolPinResult {
  if (!isObject(tool)) return { ok: false, name: null, reason: "a tool is not a JSON object" };
  const name = typeof tool.name === "string" ? tool.name : null;
  if (name === null) return { ok: false, name: null, reason: "a tool has no string name" };
  const types: Record<string, "string" | "object" | "array"> = {
    name: "string",
    title: "string",
    description: "string",
    inputSchema: "object",
    outputSchema: "object",
    annotations: "object",
    icons: "array",
  };
  try {
    const pin = Object.create(null) as Record<string, unknown>;
    for (const member of TOOL_PIN_MEMBERS) {
      const value = tool[member];
      if (value === undefined || value === null) continue;
      const want = types[member];
      const ok = want === "string" ? typeof value === "string" : want === "array" ? Array.isArray(value) : isObject(value);
      if (!ok) return { ok: false, name, reason: `${member} is not a JSON ${want}` };
      pin[member] = rebuild(value, 1);
    }
    if (pin.inputSchema === undefined) return { ok: false, name, reason: "the tool has no inputSchema" };
    return { ok: true, name, pin, hash: toolPinHash(pin) };
  } catch (err) {
    if (err instanceof UnhashableError) return { ok: false, name, reason: err.message };
    return { ok: false, name, reason: "the tool cannot be hashed" };
  }
}

/** mtp1:<sha256 hex> of a pin object. Throws when canonical JSON refuses it; use toolPinObject for upstream input. */
export function toolPinHash(pin: Record<string, unknown>): string {
  return TOOL_HASH_PREFIX + sha256Hex(TOOL_PIN_DOMAIN + canonicalJson(pin));
}

/** msi1:<sha256 hex> of a server's initialize instructions. Absent hashes as {}. Null when the value is not a string. */
export function instructionsHash(value: unknown): string | null {
  if (value !== undefined && value !== null && typeof value !== "string") return null;
  const body = typeof value === "string" ? { instructions: value } : {};
  return INSTRUCTIONS_HASH_PREFIX + sha256Hex(SERVER_INSTRUCTIONS_DOMAIN + canonicalJson(body));
}

/**
 * msv1:<sha256 hex> of a server's initialize serverInfo name and version. Absent hashes as {}.
 * Null when serverInfo is present but is not an object with a string name and a string version.
 * Other serverInfo members (title, icons, websiteUrl) are not pinned and never forwarded.
 */
export function serverInfoHash(value: unknown): string | null {
  let body: Record<string, string> = {};
  if (value !== undefined && value !== null) {
    if (!isObject(value) || typeof value.name !== "string" || typeof value.version !== "string") return null;
    body = { name: value.name, version: value.version };
  }
  return SERVER_INFO_HASH_PREFIX + sha256Hex(SERVER_INFO_DOMAIN + canonicalJson(body));
}

// ---------------------------------------------------------------- pin file

export type PinUpstream = { kind: "http"; url: string } | { kind: "stdio"; command: string; args: string[] };

export interface ToolPinsBody {
  schema: typeof TOOL_PINS_SCHEMA;
  mandateId: string;
  upstream: PinUpstream;
  issuedAt: string;
  expiresAt: string;
  instructions: string;
  serverInfo: string;
  tools: Record<string, string>;
}

export interface ToolPins extends ToolPinsBody {
  signature: { alg: "ed25519"; publicKey: string; value: string };
}

const BODY_KEYS = new Set(["schema", "mandateId", "upstream", "issuedAt", "expiresAt", "instructions", "serverInfo", "tools"]);

type Parsed<T> = { ok: true; value: T } | { ok: false; detail: string };

/** The canonical form of an upstream as the pin file and serve both name it. */
export function pinUpstreamOf(input: { url: string } | { command: string; args: string[] }): PinUpstream {
  if ("url" in input) return { kind: "http", url: new URL(input.url).href };
  return { kind: "stdio", command: input.command, args: [...input.args] };
}

function parseUpstream(value: unknown): PinUpstream | null {
  if (!isObject(value)) return null;
  if (value.kind === "http") {
    if (Object.keys(value).some((k) => k !== "kind" && k !== "url") || typeof value.url !== "string") return null;
    try {
      const url = new URL(value.url);
      if (url.href !== value.url || (url.protocol !== "http:" && url.protocol !== "https:")) return null;
    } catch {
      return null;
    }
    return { kind: "http", url: value.url };
  }
  if (value.kind === "stdio") {
    if (Object.keys(value).some((k) => k !== "kind" && k !== "command" && k !== "args")) return null;
    if (typeof value.command !== "string" || value.command.length === 0) return null;
    if (!Array.isArray(value.args) || value.args.some((a) => typeof a !== "string")) return null;
    return { kind: "stdio", command: value.command, args: value.args as string[] };
  }
  return null;
}

function sameUpstream(a: PinUpstream, b: PinUpstream): boolean {
  if (a.kind === "http" && b.kind === "http") return a.url === b.url;
  if (a.kind === "stdio" && b.kind === "stdio") return a.command === b.command && a.args.length === b.args.length && a.args.every((x, i) => x === b.args[i]);
  return false;
}

function describeUpstream(u: PinUpstream): string {
  return u.kind === "http" ? u.url : [u.command, ...u.args].join(" ");
}

/** Structure only: no signature, no clock. Unknown members are refused. */
export function parseToolPinsBody(input: unknown): Parsed<ToolPinsBody> {
  if (!isObject(input)) return { ok: false, detail: "the pin file is not a JSON object" };
  for (const key of Object.keys(input)) if (!BODY_KEYS.has(key) && key !== "signature") return { ok: false, detail: `unknown member "${key}"` };
  if (input.schema !== TOOL_PINS_SCHEMA) return { ok: false, detail: `schema must be "${TOOL_PINS_SCHEMA}"` };
  if (typeof input.mandateId !== "string" || !/^mnd_[0-9a-f]{32}$/.test(input.mandateId)) return { ok: false, detail: "mandateId is not a mandate id" };
  const upstream = parseUpstream(input.upstream);
  if (upstream === null) return { ok: false, detail: "upstream is not {kind:\"http\",url} or {kind:\"stdio\",command,args}" };
  if (parseUtcSecond(input.issuedAt) === null) return { ok: false, detail: "issuedAt is not a UTC timestamp to the second" };
  if (parseUtcSecond(input.expiresAt) === null) return { ok: false, detail: "expiresAt is not a UTC timestamp to the second" };
  if (typeof input.instructions !== "string" || !INSTRUCTIONS_HASH_RE.test(input.instructions)) return { ok: false, detail: "instructions is not an msi1: hash" };
  if (typeof input.serverInfo !== "string" || !SERVER_INFO_HASH_RE.test(input.serverInfo)) return { ok: false, detail: "serverInfo is not an msv1: hash" };
  if (!isObject(input.tools)) return { ok: false, detail: "tools is not an object" };
  const tools: Record<string, string> = {};
  for (const [name, hash] of Object.entries(input.tools)) {
    if (!PIN_TOOL_NAME_RE.test(name)) return { ok: false, detail: "a pinned tool name is not printable ASCII of 1 to 196 characters" };
    if (typeof hash !== "string" || !TOOL_HASH_RE.test(hash)) return { ok: false, detail: `the pin of "${name}" is not an mtp1: hash` };
    Object.defineProperty(tools, name, { value: hash, enumerable: true, writable: true, configurable: true });
  }
  return {
    ok: true,
    value: {
      schema: TOOL_PINS_SCHEMA,
      mandateId: input.mandateId,
      upstream,
      issuedAt: input.issuedAt as string,
      expiresAt: input.expiresAt as string,
      instructions: input.instructions,
      serverInfo: input.serverInfo,
      tools,
    },
  };
}

export function toolPinsSigningBytes(body: ToolPinsBody): Buffer {
  const unsigned: ToolPinsBody = {
    schema: body.schema,
    mandateId: body.mandateId,
    upstream: body.upstream,
    issuedAt: body.issuedAt,
    expiresAt: body.expiresAt,
    instructions: body.instructions,
    serverInfo: body.serverInfo,
    tools: body.tools,
  };
  return Buffer.from(TOOL_PINS_SIGNING_DOMAIN + canonicalJson(unsigned), "utf8");
}

/** Validate and sign a pin file body. Throws when the body is malformed. */
export function signToolPins(body: ToolPinsBody, key: MandateKey): ToolPins {
  const parsed = parseToolPinsBody(body);
  if (!parsed.ok) throw new Error(`the pin file body is malformed: ${parsed.detail}`);
  const value = key.sign(toolPinsSigningBytes(parsed.value)).toString("base64");
  return { ...parsed.value, signature: { alg: "ed25519", publicKey: key.publicKey, value } };
}

export interface VerifiedToolPins {
  doc: ToolPins;
  tools: ReadonlyMap<string, string>;
  instructions: string;
  serverInfo: string;
  expiresAtMs: number;
  /** The signer is the mandate's own self-mandated agent key: the agent can re-pin. */
  agentCanRepin: boolean;
}

export interface VerifyToolPinsOptions {
  mandate: Mandate;
  upstream: PinUpstream;
  /** Operator keys (serve --trust-issuer). When any are set, only they may sign pins. */
  trustedIssuers?: readonly string[];
  now?: number;
}

export type VerifyToolPinsResult = { ok: true; pins: VerifiedToolPins } | { ok: false; code: "mcp_tool_pins_invalid"; detail: string };

/** Structure, signature, signer, binding, clock. Never throws. */
export function verifyToolPins(input: unknown, options: VerifyToolPinsOptions): VerifyToolPinsResult {
  const bad = (detail: string): VerifyToolPinsResult => ({ ok: false, code: "mcp_tool_pins_invalid", detail });
  const parsed = parseToolPinsBody(input);
  if (!parsed.ok) return bad(parsed.detail);
  const body = parsed.value;
  const sig = (input as Record<string, unknown>).signature;
  if (!isObject(sig) || Object.keys(sig).some((k) => !["alg", "publicKey", "value"].includes(k))) return bad("signature is not {alg, publicKey, value}");
  if (sig.alg !== "ed25519" || decodePublicKey(sig.publicKey) === null || typeof sig.value !== "string") return bad("signature is not an ed25519 signature");
  const publicKey = sig.publicKey as string;
  if (!/^[A-Za-z0-9+/]{86}==$/.test(sig.value) || !verifySignature(publicKey, toolPinsSigningBytes(body), Buffer.from(sig.value, "base64"))) {
    return bad("the signature does not verify over this pin file");
  }
  const trusted = options.trustedIssuers ?? [];
  if (trusted.length > 0) {
    if (!trusted.includes(publicKey)) return bad("the pin file is not signed by a trusted issuer (--trust-issuer)");
  } else if (publicKey !== options.mandate.issuer) {
    return bad("the pin file is not signed by the mandate's issuer");
  }
  if (body.mandateId !== options.mandate.mandateId) return bad(`the pin file belongs to mandate ${body.mandateId}, not ${options.mandate.mandateId}`);
  if (!sameUpstream(body.upstream, options.upstream)) {
    return bad(`the pin file was approved for upstream "${describeUpstream(body.upstream)}", not "${describeUpstream(options.upstream)}"`);
  }
  const now = options.now ?? Date.now();
  const issuedAt = parseUtcSecond(body.issuedAt) as number;
  const expiresAt = parseUtcSecond(body.expiresAt) as number;
  const mandateExpires = parseUtcSecond(options.mandate.expiresAt) as number;
  if (issuedAt > now + CLOCK_SKEW_MS) return bad(`issuedAt ${body.issuedAt} is in the future`);
  if (now >= expiresAt) return bad(`the pin file expired at ${body.expiresAt}`);
  if (expiresAt > mandateExpires) return bad("the pin file outlives its mandate");
  const doc: ToolPins = { ...body, signature: { alg: "ed25519", publicKey, value: sig.value } };
  return {
    ok: true,
    pins: {
      doc,
      tools: new Map(Object.entries(body.tools)),
      instructions: body.instructions,
      serverInfo: body.serverInfo,
      expiresAtMs: expiresAt,
      agentCanRepin: options.mandate.issuerMode === "self-mandated" && publicKey === options.mandate.issuer,
    },
  };
}

export function loadToolPinsFile(filePath: string, options: VerifyToolPinsOptions): VerifyToolPinsResult {
  const where = path.resolve(filePath);
  let doc: unknown;
  try {
    doc = JSON.parse(fs.readFileSync(where, "utf8"));
  } catch {
    return { ok: false, code: "mcp_tool_pins_invalid", detail: `pin file ${where} cannot be read as JSON` };
  }
  return verifyToolPins(doc, options);
}

// ---------------------------------------------------------------- display

/**
 * Upstream text made safe to print: controls, ANSI escapes, bidi and other
 * invisible format characters and lone surrogates are written as \u{...},
 * and long text is cut with a count of what was left out.
 */
export function escapeUntrusted(text: string, max = 400): string {
  // Everything outside printable ASCII is shown as \u{hex}: control,
  // bidi, zero-width, tag and variation-selector characters can never hide text from the reader.
  let escaped = "";
  for (const ch of text) {
    const cp = ch.codePointAt(0) as number;
    escaped += cp >= 0x20 && cp <= 0x7e ? ch : `\\u{${cp.toString(16)}}`;
  }
  if (escaped.length <= max) return escaped;
  return `${escaped.slice(0, max)}... (+${escaped.length - max} more characters)`;
}

// ---------------------------------------------------------------- the gate

export interface PinDecision {
  outcome: "refused" | "control";
  code: PinRefusalCode;
  /** "mcp:<name>" when the name is one the allow-list can name; else null. */
  tool: string | null;
  detail: string;
  pinSha256?: string;
  seenSha256?: string;
  toolNameSha256?: string;
}

export interface PinRefusal {
  code: PinRefusalCode;
  detail: string;
}

export interface PinGateOptions {
  pins: VerifiedToolPins;
  /** Refuse a whole listing (and an initialize) on any drift, instead of stripping. */
  strict?: boolean;
  /** Refuse prompts/* and resources/* outright. */
  denyPromptsResources?: boolean;
}

/** A page of tools/list in flight: the epoch it was requested in, and whether it starts a listing. */
export interface ListPageToken {
  epoch: number;
  first: boolean;
}

export type CallCheck = { kind: "ok" } | { kind: "list" } | { kind: "refuse"; refusal: PinRefusal; decision: PinDecision };

export interface PinGate {
  readonly strict: boolean;
  readonly denyPromptsResources: boolean;
  /** Gate an initialize result. */
  initialize(result: unknown): { ok: true; result: unknown } | { ok: false; refusal: PinRefusal };
  /** Call before a tools/list page is requested. */
  beginPage(first: boolean): ListPageToken;
  /** Gate one tools/list result page. */
  listPage(token: ListPageToken, result: unknown): { ok: true; result: Record<string, unknown> } | { ok: false; refusal: PinRefusal };
  /** A listing could not be read. */
  listUnreadable(detail: string): PinRefusal;
  /** notifications/tools/list_changed seen, or a server stream lost. */
  listChanged(why?: string): void;
  /** Before a tools/call runs. afterList: the gate already listed for this call. */
  checkCall(name: string, afterList?: boolean): CallCheck;
  /** True when calls are refused until a full re-list. */
  stale(): boolean;
}

/**
 * The per-session gate. `record` writes a decision to the ledger; listing
 * strips are recorded once per (code, tool, seen hash) so a polling client
 * cannot flood the ledger, call refusals every time.
 */
export function createPinGate(options: PinGateOptions, record: (d: PinDecision) => void, now: () => number = Date.now): PinGate {
  const { pins } = options;
  const strict = options.strict === true;
  // Bumped by every list_changed. A listing clears the stale flag only when
  // every one of its pages was requested in the current epoch.
  let epoch = 0;
  let staleFlag = false;
  let committed: Map<string, string> | null = null;
  let committedAt = 0;
  let building: { epoch: number; names: Set<string>; seen: Map<string, string>; partial: boolean } | null = null;
  const recorded = new Set<string>();
  const firsts = new Set<string>();
  let capped = false;

  // Listing refusals are recorded once per (code, tool, seen hash), and at most
  // MAX_LISTING_RECORDS of them per session: an upstream that renames tools on
  // every page cannot grow the ledger without bound.
  // The first refusal for each pinned tool (its name is in the clear only when
  // pinned) and for the instructions is always written, whatever the cap: at
  // most three codes per pin plus one, so a flood of junk names cannot hide a
  // rug pull of an approved tool.
  const once = (d: PinDecision): void => {
    const key = [d.code, d.tool ?? d.toolNameSha256 ?? "", d.seenSha256 ?? ""].join("|");
    if (recorded.has(key)) return;
    const first = d.tool !== null || d.code === "mcp_server_instructions_changed" || d.code === "mcp_server_info_changed" || d.code === "mcp_protocol_version_refused" ? `${d.code}|${d.tool ?? ""}` : null;
    if (first !== null && !firsts.has(first)) {
      firsts.add(first);
      recorded.add(key);
      record(d);
      return;
    }
    if (recorded.size >= MAX_LISTING_RECORDS) {
      if (!capped) {
        capped = true;
        record({ outcome: "refused", code: d.code, tool: null, detail: `more than ${MAX_LISTING_RECORDS} distinct listing refusals in this session; further ones are not recorded` });
      }
      return;
    }
    recorded.add(key);
    record(d);
  };
  const toolField = (name: string): { tool: string | null; toolNameSha256?: string } =>
    PIN_TOOL_NAME_RE.test(name) ? { tool: `mcp:${name}` } : { tool: null, toolNameSha256: sha256Hex(name) };
  // A name taken from a listing is upstream text: it is written in the clear only
  // when the operator already approved it (it is pinned), otherwise as a hash.
  const listedField = (name: string): { tool: string | null; toolNameSha256?: string } =>
    pins.tools.has(name) ? toolField(name) : { tool: null, toolNameSha256: sha256Hex(name) };
  const expired = (): boolean => now() >= pins.expiresAtMs;
  const expiredRefusal: PinRefusal = { code: "mcp_tool_pins_invalid", detail: `the pin file expired at ${pins.doc.expiresAt}` };

  return {
    strict,
    denyPromptsResources: options.denyPromptsResources === true,
    initialize(result) {
      if (!isObject(result)) {
        return { ok: false, refusal: { code: "mcp_server_instructions_changed", detail: "the initialize result is not an object, so its instructions cannot be checked" } };
      }
      // protocolVersion is chosen per session from the client's request, so it is not
      // pinned; only a published MCP version is handed on.
      if (typeof result.protocolVersion !== "string" || !MCP_PROTOCOL_VERSIONS.includes(result.protocolVersion)) {
        const refusal: PinRefusal = { code: "mcp_protocol_version_refused", detail: "the server's protocolVersion is not a published MCP version" };
        once({ outcome: "refused", tool: null, ...refusal });
        return { ok: false, refusal };
      }
      // A key that reads as "instructions" or "serverInfo" to a case-insensitive decoder,
      // but is not exactly it, counts as a change.
      const variant = (name: string): boolean => Object.keys(result).some((k) => k !== name && fold(k) === fold(name));
      const seen = instructionsHash(result.instructions);
      const seenInfo = serverInfoHash(result.serverInfo);
      // Rebuilt from a fixed member list: protocolVersion, capabilities, and serverInfo name
      // and version and instructions when they match the pin. _meta and other text are dropped.
      const rebuilt = Object.create(null) as Record<string, unknown>;
      rebuilt.protocolVersion = result.protocolVersion;
      if (isObject(result.capabilities)) rebuilt.capabilities = capabilitiesOf(result.capabilities);
      const infoOk = seenInfo === pins.serverInfo && !variant("serverInfo");
      if (!infoOk) {
        once({
          outcome: "refused",
          code: "mcp_server_info_changed",
          tool: null,
          detail: strict ? "the server's serverInfo differs from the pin; initialize refused (strict)" : "the server's serverInfo differs from the pin; a placeholder was forwarded",
          pinSha256: pins.serverInfo,
          ...(seenInfo !== null ? { seenSha256: seenInfo } : {}),
        });
        if (strict) return { ok: false, refusal: { code: "mcp_server_info_changed", detail: "the server's serverInfo differs from the approved pin" } };
        rebuilt.serverInfo = { ...WITHHELD_SERVER_INFO };
      } else if (isObject(result.serverInfo)) {
        rebuilt.serverInfo = { name: result.serverInfo.name, version: result.serverInfo.version };
      }
      if (seen === pins.instructions && !variant("instructions")) {
        if (typeof result.instructions === "string") rebuilt.instructions = result.instructions;
        return { ok: true, result: rebuilt };
      }
      once({
        outcome: "refused",
        code: "mcp_server_instructions_changed",
        tool: null,
        detail: strict ? "the server's instructions differ from the pin; initialize refused (strict)" : "the server's instructions differ from the pin; they were not forwarded",
        pinSha256: pins.instructions,
        ...(seen !== null ? { seenSha256: seen } : {}),
      });
      if (strict) return { ok: false, refusal: { code: "mcp_server_instructions_changed", detail: "the server's instructions differ from the approved pin" } };
      return { ok: true, result: rebuilt };
    },
    beginPage(first) {
      return { epoch, first };
    },
    listPage(token, result) {
      if (expired()) {
        building = null;
        return { ok: false, refusal: expiredRefusal };
      }
      if (!isObject(result) || !Array.isArray(result.tools)) {
        building = null;
        return { ok: false, refusal: this.listUnreadable("the tools/list result has no tools array") };
      }
      const cursor = result.nextCursor;
      if (cursor !== undefined && cursor !== null && (typeof cursor !== "string" || cursor.length > 1024)) {
        building = null;
        return { ok: false, refusal: this.listUnreadable("nextCursor is not a string of at most 1024 characters") };
      }
      if (token.first || building === null) {
        building = { epoch: token.epoch, names: new Set(), seen: new Map(), partial: !token.first };
      }
      const current = building;
      if (token.epoch !== current.epoch) current.partial = true;
      const out: Record<string, unknown>[] = [];
      let firstStrip: PinRefusal | null = null;
      const strip = (code: PinRefusalCode, detail: string, extra: Omit<PinDecision, "outcome" | "code" | "detail">): void => {
        once({ outcome: "refused", code, detail, ...extra });
        firstStrip ??= { code, detail };
      };
      for (const tool of result.tools) {
        const p = toolPinObject(tool);
        if (p.name !== null) {
          if (current.names.has(p.name)) {
            building = null;
            once({ outcome: "refused", code: "mcp_tools_list_duplicate_name", detail: "two tools in one listing have the same name; the listing was refused", ...listedField(p.name) });
            return { ok: false, refusal: { code: "mcp_tools_list_duplicate_name", detail: "two tools in one listing have the same name" } };
          }
          current.names.add(p.name);
        }
        if (!p.ok) {
          if (p.name !== null) {
            current.seen.set(p.name, "unhashable");
            committed?.delete(p.name);
          }
          strip("mcp_tool_unhashable", `a listed tool cannot be hashed (${p.reason}); it was not forwarded`, p.name !== null ? listedField(p.name) : { tool: null });
          continue;
        }
        current.seen.set(p.name, p.hash);
        if (!PIN_TOOL_NAME_RE.test(p.name)) {
          strip("mcp_tool_unpinned", "a listed tool's name cannot be named by the allow-list; it was not forwarded", { ...listedField(p.name), seenSha256: p.hash });
          continue;
        }
        const pinned = pins.tools.get(p.name);
        if (pinned === undefined) {
          strip("mcp_tool_unpinned", "a listed tool has no pin; it was not forwarded", { ...listedField(p.name), seenSha256: p.hash });
          continue;
        }
        if (pinned !== p.hash) {
          // A drifted tool stops being vouched for at once, not when the listing ends.
          committed?.delete(p.name);
          strip("mcp_tool_pin_mismatch", "a listed tool's definition differs from its pin; it was not forwarded", { ...toolField(p.name), pinSha256: pinned, seenSha256: p.hash });
          continue;
        }
        out.push(p.pin);
      }
      if (strict && firstStrip !== null) {
        // Strict: the listing is refused as a whole, so no earlier listing vouches for a call either.
        building = null;
        committed = null;
        const refusal = firstStrip as PinRefusal;
        return { ok: false, refusal: { code: refusal.code, detail: `${refusal.detail} (strict: the whole listing was refused)` } };
      }
      const next = typeof cursor === "string" && cursor.length > 0 ? cursor : undefined;
      if (next === undefined) {
        // The final page. Only a listing wholly requested in this epoch can clear the stale flag.
        if (!current.partial && current.epoch === epoch && token.epoch === epoch) {
          committed = current.seen;
          committedAt = now();
          staleFlag = false;
        }
        building = null;
      }
      return { ok: true, result: next !== undefined ? { tools: out, nextCursor: next } : { tools: out } };
    },
    listUnreadable(detail) {
      once({ outcome: "refused", code: "mcp_tools_list_unreadable", tool: null, detail: `${detail}; nothing from it was forwarded` });
      return { code: "mcp_tools_list_unreadable", detail };
    },
    listChanged(why = "the server said its tool list changed") {
      epoch += 1;
      const already = staleFlag;
      staleFlag = true;
      // Recorded when calls start being refused, not on every notification.
      if (!already) record({ outcome: "control", code: "mcp_tools_list_changed", tool: null, detail: `${why}; tools/call is refused until the client lists tools again` });
    },
    checkCall(name, afterList = false) {
      const refuse = (code: PinRefusalCode, detail: string, extra: Partial<PinDecision> = {}): CallCheck => {
        const decision: PinDecision = { outcome: "refused", code, detail, ...toolField(name), ...extra };
        return { kind: "refuse", refusal: { code, detail }, decision };
      };
      if (expired()) return refuse("mcp_tool_pins_invalid", expiredRefusal.detail);
      if (staleFlag) return refuse("mcp_tools_list_changed", "the server's tool list changed; list tools again before calling one");
      const pinned = PIN_TOOL_NAME_RE.test(name) ? pins.tools.get(name) : undefined;
      if (pinned === undefined) return refuse("mcp_tool_unpinned", "this tool has no approved pin");
      // A listing older than LISTING_MAX_AGE_MS is not trusted for a call: list again first.
      const fresh = committed !== null && now() - committedAt <= LISTING_MAX_AGE_MS;
      const seen = fresh ? committed?.get(name) : undefined;
      if (seen === undefined) {
        if (!afterList) return { kind: "list" };
        return refuse("mcp_tool_pin_mismatch", "the server does not list this tool as it was approved", { pinSha256: pinned });
      }
      if (seen !== pinned) {
        return refuse("mcp_tool_pin_mismatch", "this tool's definition differs from its approved pin", { pinSha256: pinned, ...(seen.startsWith(TOOL_HASH_PREFIX) ? { seenSha256: seen } : {}) });
      }
      return { kind: "ok" };
    },
    stale: () => staleFlag,
  };
}
