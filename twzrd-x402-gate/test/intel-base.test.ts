/**
 * The trust service's base URL must be https, or plain http to a loopback address. A bad value
 * throws at config time, so no payment is approved on an answer that could be changed on the way.
 * Run: npx tsx --test test/intel-base.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { checkedIntelBase, resolveConfig } from "../src/config.js";

test("https and loopback http are accepted, and trailing slashes are dropped", () => {
  assert.equal(resolveConfig({ intelBase: "https://intel.example//" }).intelBase, "https://intel.example");
  assert.equal(resolveConfig({ intelBase: "https://intel.example/base/" }).intelBase, "https://intel.example/base");
  for (const ok of ["http://127.0.0.1:8080", "http://localhost:3000", "http://[::1]:9", "http://127.9.9.9"]) {
    assert.equal(checkedIntelBase(ok), ok);
  }
});

test("plain http to another machine, other schemes and non-URLs are refused", () => {
  for (const bad of ["http://intel.example", "http://10.0.0.5:8080", "http://127.0.0.1.evil.example", "http://0.0.0.0:8080", "ftp://intel.example", "file:///etc/passwd", "javascript:alert(1)", "data:text/plain,x", "intel.twzrd.xyz", "//intel.twzrd.xyz", ""]) {
    assert.throws(() => resolveConfig({ intelBase: bad }), /\[twzrd\] intelBase/, JSON.stringify(bad));
  }
});

test("TWZRD_INTEL_BASE is checked the same way, and an override still wins", () => {
  const saved = process.env.TWZRD_INTEL_BASE;
  try {
    process.env.TWZRD_INTEL_BASE = "http://intel.example";
    assert.throws(() => resolveConfig(), /\[twzrd\] intelBase must be an https URL/);
    assert.equal(resolveConfig({ intelBase: "https://intel.example" }).intelBase, "https://intel.example");
    delete process.env.TWZRD_INTEL_BASE;
    assert.equal(resolveConfig().intelBase, "https://intel.twzrd.xyz");
  } finally {
    if (saved === undefined) delete process.env.TWZRD_INTEL_BASE;
    else process.env.TWZRD_INTEL_BASE = saved;
  }
});

test("the error does not repeat the value, which can carry a token", () => {
  assert.throws(
    () => resolveConfig({ intelBase: "http://user:s3cret-token@intel.example/?key=s3cret-token" }),
    (e: Error) => !e.message.includes("s3cret-token") && !e.message.includes("intel.example"),
  );
});
