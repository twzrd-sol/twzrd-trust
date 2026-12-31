import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { getJson, NetError } from "../src/http.js";

test("an answer larger than 8 MB is refused, and one below it is read", async () => {
  let size = 0;
  const server = createServer((_q, res) => res.end(`"${"a".repeat(size)}"`));
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  try {
    size = 8 * 1024 * 1024 - 2;
    assert.equal(((await getJson(url)) as string).length, size);
    size += 1;
    await assert.rejects(getJson(url), (e) => e instanceof NetError && /too large/.test(e.message));
  } finally {
    server.closeAllConnections();
    await new Promise((ok) => server.close(ok));
  }
});
