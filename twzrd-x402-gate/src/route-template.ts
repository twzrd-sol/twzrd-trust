/**
 * A route template is not a URL anyone can call.
 *
 * x402 discovery can list a dynamic route by its template (`/quote/:ticker`,
 * `/item/{id}`, `/docs/[slug]`) instead of by a URL with the parameter filled
 * in. Requesting the template as written asks the seller about a resource that
 * does not exist, and paying for it buys nothing (x402-foundation/x402#4284).
 * The gate never probes or picks such a URL, and never hands one to a hook.
 */

/** In a path: `{name}`, `[name]` or `[...name]`, or a segment that starts `:name`. */
const PATH_PLACEHOLDER =
  /\{[^/{}]+\}|\[(?:\.\.\.)?[A-Za-z_][\w.-]*\]|(?:^|\/):[A-Za-z_]\w*/;

/**
 * In a query, only `{name}`. Brackets are ordinary query syntax
 * (`filter[status]=open`), and a JSON value is not an identifier in braces.
 */
const QUERY_PLACEHOLDER = /\{[A-Za-z_][\w.-]*\}/;

/** The value plus up to two rounds of percent-decoding (`%7Bid%7D`, `%257Bid%257D`). */
function decodings(value: string): string[] {
  const out = [value];
  let current = value;
  for (let round = 0; round < 2; round += 1) {
    let next: string;
    try {
      next = decodeURIComponent(current);
    } catch {
      break;
    }
    if (next === current) break;
    out.push(next);
    current = next;
  }
  return out;
}

/**
 * True when `url` still carries a route placeholder. `url` is absolute or a
 * path such as `/v1/intel/quick/{pubkey}`. A placeholder is `{name}`, `:name`
 * or `[name]` in the path, raw or percent-encoded once or twice, or `{name}` in
 * the query.
 */
export function isRouteTemplateUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url, "https://route-template.invalid");
  } catch {
    return false;
  }
  if (decodings(parsed.pathname).some((path) => PATH_PLACEHOLDER.test(path))) return true;
  return decodings(parsed.search).some((query) => QUERY_PLACEHOLDER.test(query));
}

/**
 * Seller-declared route templates (routerPrivacy "template").
 *
 * A declaration is what the gate sends to Intel as the subject of a preflight,
 * byte for byte. So one that carries user information, a query, a fragment, an
 * empty segment or a spelling the URL parser rewrites is refused here, before
 * it can be matched or sent. These helpers are shared by config resolution
 * (which throws) and by matching (which skips): both must agree on what a
 * valid declaration and a path segment are.
 */

/** A whole path segment that is a single-segment placeholder: ":name", "{name}" or "[name]". */
const NAMED_PLACEHOLDER = /^(?::[A-Za-z_]\w*|\{[^{}]+\}|\[[^\[\]]+\])$/;

/** True for a decoded path segment that matches exactly one concrete segment. */
export function isTemplatePlaceholderSegment(segment: string): boolean {
  return NAMED_PLACEHOLDER.test(segment);
}

/** Percent-decode one path segment; a malformed escape is left as written. */
export function decodePathSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/**
 * The segments of an http(s) URL path, with every boundary kept: "/a//b/" is
 * ["a", "", "b", ""] and the root "/" is [""]. Nothing is filtered, so a
 * repeated or trailing separator is never read as the same route.
 */
export function pathSegments(pathname: string): string[] {
  return pathname.slice(1).split("/");
}

/** True for exactly the string a URL parser gives back as its origin (http or https). */
export function isCanonicalHttpOrigin(value: unknown): value is string {
  if (typeof value !== "string") return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (url.protocol === "https:" || url.protocol === "http:") && url.origin === value;
}

/**
 * Why `template`, declared under `origin`, may not be used; undefined when it
 * may. The reason never repeats the declaration: it can hold credentials.
 *
 * A valid declaration is an ASCII string that begins with its canonical origin
 * and a slash, followed by at least one path segment, none of them empty. No
 * whitespace, backslash, query, fragment, user information, dot segment,
 * encoded separator, malformed escape or catch-all placeholder.
 */
export function routeTemplateRefusal(origin: string, template: unknown): string | undefined {
  if (typeof template !== "string") return "is not a string";
  if (/[^\x21-\x7e]/.test(template)) {
    return "contains whitespace, a control character or a non-ASCII character";
  }
  if (template.includes("\\")) return "contains a backslash";
  if (template.includes("?") || template.includes("#")) return "has a query string or a fragment";
  if (!template.startsWith(origin + "/")) {
    return "does not begin with its origin and a slash (wrong origin, user information, an uppercase host or a default port)";
  }
  let parsed: URL;
  try {
    parsed = new URL(template);
  } catch {
    return "does not parse as a URL";
  }
  if (parsed.username !== "" || parsed.password !== "") return "has user information";
  for (const raw of template.slice(origin.length + 1).split("/")) {
    if (raw === "") return "has an empty path segment (a repeated or trailing slash, or no path)";
    if (/%2f|%5c/i.test(raw)) return "encodes a path separator";
    let decoded: string;
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      return "has a malformed percent-escape";
    }
    if (decoded === "." || decoded === "..") return "has a dot segment";
    if (decoded.startsWith("[...")) {
      return "uses a catch-all placeholder; a placeholder matches exactly one segment";
    }
  }
  return undefined;
}
