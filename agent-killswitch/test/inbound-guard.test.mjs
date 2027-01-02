// A web page must not reach the proxy: it holds the operator's upstream key and has no sign-in.
// Pure checks on inboundRefusal, then the same requests against a real listener with a fake upstream.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { inboundRefusal, isLoopbackAddress, parseAllowedHosts } from "../dist/inbound-guard.js";
import { createServer } from "../dist/index.js";
import { loadConfig } from "../dist/config.js";

const LOOP = { localAddress: "127.0.0.1", localPort: 4020 };

test("a plain local client is let through", () => {
  assert.equal(inboundRefusal({ host: "127.0.0.1:4020" }, LOOP), null);
  assert.equal(inboundRefusal({ host: "LOCALHOST:4020" }, LOOP), null);
  assert.equal(inboundRefusal({ host: "[::1]:4020" }, { localAddress: "::1", localPort: 4020 }), null);
  assert.equal(inboundRefusal({ host: "127.0.0.1:4020" }, { localAddress: "::ffff:127.0.0.1", localPort: 4020 }), null);
  assert.equal(inboundRefusal({ host: "127.0.0.1", "sec-fetch-site": "none" }, { localAddress: "127.0.0.1", localPort: 80 }), null);
});

test("anything a web page sends is refused", () => {
  const ok = { host: "127.0.0.1:4020" };
  assert.equal(inboundRefusal({ ...ok, origin: "https://evil.example" }, LOOP), "browser_origin_not_allowed");
  assert.equal(inboundRefusal({ ...ok, origin: "null" }, LOOP), "browser_origin_not_allowed");
  assert.equal(inboundRefusal({ ...ok, origin: "http://127.0.0.1:4020" }, LOOP), "browser_origin_not_allowed");
  for (const site of ["cross-site", "same-site", "same-origin", "Cross-Site", ""]) {
    assert.equal(inboundRefusal({ ...ok, "sec-fetch-site": site }, LOOP), "browser_origin_not_allowed", site);
  }
});

test("on loopback the Host must be a loopback name (DNS rebinding)", () => {
  for (const host of ["attacker.example:4020", "attacker.example", "127.0.0.1.attacker.example:4020", "localhost.attacker.example:4020", "0.0.0.0:4020", "10.0.0.5:4020", "localhost.", "localhost.:4020", "user@127.0.0.1:4020", "127.0.0.1 :4020", "[::ffff:127.0.0.1]:4020", "1270.0.0.1:4020", "127.0.0.1:4020x"]) {
    assert.equal(inboundRefusal({ host }, LOOP), "host_not_allowed", host);
  }
  assert.equal(inboundRefusal({}, LOOP), "host_not_allowed", "no Host");
  assert.equal(inboundRefusal({ host: "  " }, LOOP), "host_not_allowed", "blank Host");
});

test("a loopback name passes on any port, so a tunnel or another loopback address keeps working", () => {
  // ssh -L 5000:127.0.0.1:4020, a mapped port, KILLSWITCH_HOST=127.0.0.2: none of these is a
  // name a web page can make a browser send for its own origin.
  for (const host of ["localhost:5000", "127.0.0.1:4021", "127.0.0.1", "localhost", "127.0.0.2:4020", "[::1]:9", "[::1]"]) {
    assert.equal(inboundRefusal({ host }, LOOP), null, host);
  }
  assert.equal(inboundRefusal({ host: "localhost:5000", origin: "http://localhost:5000" }, LOOP), "browser_origin_not_allowed");
});

test("a header that arrives as a list is judged whole", () => {
  const ok = { host: "127.0.0.1:4020" };
  assert.equal(inboundRefusal({ ...ok, "sec-fetch-site": ["none", "cross-site"] }, LOOP), "browser_origin_not_allowed");
  assert.equal(inboundRefusal({ host: ["127.0.0.1:4020", "attacker.example"] }, LOOP), "host_not_allowed");
});

test("KILLSWITCH_ALLOWED_HOSTS adds names, with or without a port", () => {
  const allowedHosts = parseAllowedHosts(" Killswitch , proxy.internal:4020 , agent_killswitch ");
  assert.deepEqual([...allowedHosts].sort(), ["agent_killswitch", "killswitch", "proxy.internal:4020"]);
  const lan = { localAddress: "10.0.0.5", localPort: 4020, allowedHosts };
  assert.equal(inboundRefusal({ host: "killswitch:4020" }, lan), null);
  assert.equal(inboundRefusal({ host: "killswitch" }, lan), null);
  assert.equal(inboundRefusal({ host: "proxy.internal:4020" }, lan), null);
  assert.equal(inboundRefusal({ host: "proxy.internal:9999" }, lan), "host_not_allowed");
  assert.equal(inboundRefusal({ host: "attacker.example:4020" }, lan), "host_not_allowed");
  // The listener's own loopback names do not pass on a non-loopback connection.
  assert.equal(inboundRefusal({ host: "127.0.0.1:4020" }, lan), "host_not_allowed");
  assert.equal(inboundRefusal({ host: "killswitch:4020", origin: "https://evil.example" }, lan), "browser_origin_not_allowed");
});

test("a KILLSWITCH_ALLOWED_HOSTS entry that is not a host name stops the start, and is not repeated", () => {
  for (const raw of ["http://killswitch:4020", "*.internal", "bad host", "killswitch,", "killswitch,,proxy", "killswitch/v1", "a".repeat(256)]) {
    assert.throws(() => parseAllowedHosts(raw), /KILLSWITCH_ALLOWED_HOSTS: entry \d+ is not a host name/, raw);
  }
  // Punctuation that is not a host, and a port that is not a number. Each would only ever match a
  // Host that is the same text, but accepting it would also silence the start-up warning.
  for (const raw of [":", "[", "]", "[]", "..", "a..b", "-", "::", ".internal", "-proxy", "proxy-", "localhost:", "localhost:abc", "localhost:123456", "[::1", "::1]"]) {
    assert.throws(() => parseAllowedHosts(raw), /KILLSWITCH_ALLOWED_HOSTS: entry 1 is not a host name/, raw);
  }
  for (const ok of ["killswitch", "killswitch:4020", "agent_killswitch", "proxy.internal.", "a", "10.0.0.5:8080", "[::1]", "[fd00::2]:4020"]) {
    assert.deepEqual([...parseAllowedHosts(ok)], [ok], ok);
  }
  assert.throws(() => parseAllowedHosts("killswitch, http://user:s3cret@proxy"), (e) => /entry 2 /.test(e.message) && !e.message.includes("s3cret"));
  // Unset, empty and blank mean "no list", not an error.
  for (const raw of [undefined, "", "   "]) assert.equal(parseAllowedHosts(raw).size, 0);
});

test("a container listener with no allow-list keeps working, minus browsers", () => {
  const lan = { localAddress: "172.17.0.2", localPort: 4020 };
  assert.equal(inboundRefusal({ host: "killswitch:4020" }, lan), null);
  assert.equal(inboundRefusal({ host: "killswitch:4020", "sec-fetch-site": "cross-site" }, lan), "browser_origin_not_allowed");
});

test("isLoopbackAddress", () => {
  for (const a of ["127.0.0.1", "127.8.9.1", "::1", "::ffff:127.0.0.1"]) assert.equal(isLoopbackAddress(a), true, a);
  for (const a of ["10.0.0.1", "0.0.0.0", "::", "::ffff:10.0.0.1", "", undefined, "localhost"]) assert.equal(isLoopbackAddress(a), false, String(a));
});

// End to end: the three requests that worked against 0.6.0, and one ordinary call that must still work.
test("the listener refuses browser-shaped requests before any route and never calls upstream", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ks-inbound-"));
  let upstreamCalls = 0;
  const upstream = http.createServer((req, res) => {
    upstreamCalls += 1;
    req.resume();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: "x", object: "chat.completion", model: "gpt-4o-mini", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 } }));
  });
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  const saved = { ...process.env };
  Object.assign(process.env, {
    KILLSWITCH_UPSTREAM_BASE_URL: `http://127.0.0.1:${upstream.address().port}/v1`,
    OPENAI_API_KEY: "sk-test-not-a-real-key",
    KILLSWITCH_LEDGER_PATH: path.join(tmp, "ledger.jsonl"),
    KILLSWITCH_KILL_FILE: path.join(tmp, ".kill"),
    KILLSWITCH_PAUSE_FILE: path.join(tmp, ".pause"),
    TWZRD_STATE_DIR: path.join(tmp, "state"),
  });
  delete process.env.KILLSWITCH_CONFIG;
  // The listener is not built with a list it could not read, and no ledger is opened for it.
  process.env.KILLSWITCH_ALLOWED_HOSTS = "http://killswitch:4020";
  assert.throws(() => createServer(loadConfig()), /KILLSWITCH_ALLOWED_HOSTS: entry 1/);
  assert.equal(fs.existsSync(path.join(tmp, "ledger.jsonl")), false);
  delete process.env.KILLSWITCH_ALLOWED_HOSTS;
  const server = createServer(loadConfig());
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  t.after(() => {
    server.close();
    upstream.close();
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // node:http lets a test set Host and Origin freely, which fetch does not.
  const call = (method, route, headers, body) => new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: route, headers }, (res) => {
      let text = "";
      res.setEncoding("utf8").on("data", (c) => (text += c)).on("end", () => resolve({ status: res.statusCode, json: JSON.parse(text) }));
    });
    req.on("error", reject);
    req.end(body);
  });
  const chat = JSON.stringify({ model: "gpt-4o-mini", messages: [{ role: "user", content: "hi" }], max_tokens: 5 });
  const own = `127.0.0.1:${port}`;

  const crossSite = await call("POST", "/v1/chat/completions", { host: own, origin: "https://evil.example", "sec-fetch-site": "cross-site", "content-type": "text/plain;charset=UTF-8" }, chat);
  assert.equal(crossSite.status, 403);
  assert.equal(crossSite.json.error.code, "browser_origin_not_allowed");

  const rebound = await call("POST", "/v1/chat/completions", { host: `attacker.example:${port}`, "content-type": "application/json" }, chat);
  assert.equal(rebound.status, 403);
  assert.equal(rebound.json.error.code, "host_not_allowed");

  const health = await call("GET", "/healthz", { host: `attacker.example:${port}` });
  assert.equal(health.status, 403);
  assert.equal(health.json.hour_usd, undefined, "spend figures are not shown to a rebound page");

  const kill = await call("POST", "/kill", { host: own, origin: "https://evil.example", "content-type": "application/x-www-form-urlencoded" }, "a=1");
  assert.equal(kill.status, 403);
  assert.equal(fs.existsSync(path.join(tmp, ".kill")), false, "a web page cannot stop the proxy");

  assert.equal(upstreamCalls, 0, "no refused request reached upstream");

  const local = await call("POST", "/v1/chat/completions", { host: own, "content-type": "application/json" }, chat);
  assert.equal(local.status, 200);
  assert.equal(upstreamCalls, 1);
  assert.equal((await call("GET", "/healthz", { host: `localhost:${port}` })).status, 200);
  assert.equal((await call("POST", "/kill", { host: own }, "")).status, 200, "a local client can still stop it");
});
