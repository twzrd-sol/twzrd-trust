/**
 * Distribution hygiene for what this mirror publishes (2026-12-02).
 *
 * Smithery shut down its hosted MCP proxy (server.smithery.ai, run.tools), its
 * managed keys and its CLI on 2026-10-31. twzrd-mcp-server's README still linked
 * a Smithery listing until 0.6.8. No tracked file links there or runs its CLI,
 * and no README names it. The npm package also carries the mcpName the official
 * MCP Registry checks before it lists an npm package (npm versions are immutable,
 * so it has to ship in the tarball).
 *
 * Run: npm run test:distribution-hygiene
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SELF = "scripts/distribution-hygiene.test.mjs";
const TEXT = /\.(md|mjs|cjs|js|ts|json|ya?ml|txt|html)$/;
const OBSOLETE_LINK = new RegExp(
  [
    String.raw`smithery\.ai`,
    String.raw`run\.tools`,
    String.raw`@smithery\/`,
    // the CLI through any runner, flags or version: npx -y smithery@latest, pnpm dlx smithery
    String.raw`\b(?:npx|bunx|pnpx|(?:pnpm|yarn)\s+dlx)\s+(?:-{1,2}[\w-]+\s+)*smithery\b`,
    // a bare CLI subcommand: smithery install, smithery run, smithery mcp publish
    String.raw`\bsmithery(?:@\S+)?\s+(?:mcp|auth|login|logout|publish|deploy|search|install|uninstall|run|dev|build|inspect|playground|list|namespace|skills?)\b`,
  ].join("|"),
  "i",
);
const OBSOLETE_MENTION = /smithery|run\.tools/i;

function trackedText() {
  const files = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8" })
    .split("\0")
    .filter((rel) => rel && rel !== SELF && TEXT.test(rel));
  const out = [];
  for (const rel of files) {
    try {
      out.push([rel, readFileSync(join(ROOT, rel), "utf8")]);
    } catch {
      // deleted in the working tree, or a symlink to a directory
    }
  }
  return out;
}

const hitsFor = (files, pattern) =>
  files.flatMap(([rel, text]) =>
    text.split("\n").flatMap((line, i) => (pattern.test(line) ? [`${rel}:${i + 1}`] : [])),
  );

test("the patterns catch the links and commands they exist for", () => {
  for (const s of [
    "[listed on Smithery](https://smithery.ai/servers/wzrd/twzrd-agent-intel)",
    "https://server.smithery.ai/@wzrd/twzrd-agent-intel/mcp",
    'npx smithery mcp publish "https://intel.twzrd.xyz/mcp"',
    "SMITHERY_API_KEY=x npx @smithery/cli mcp publish",
    "connect through run.tools",
    "npx smithery install @wzrd/twzrd-agent-intel --client claude",
    "npx -y smithery@latest mcp publish https://intel.twzrd.xyz/mcp",
    "smithery run wzrd/twzrd-agent-intel",
    "pnpm dlx smithery dev",
  ]) {
    assert.match(s, OBSOLETE_LINK);
  }
  assert.doesNotMatch("Smithery shut down its hosted MCP proxy on 2026-10-31.", OBSOLETE_LINK);
  assert.doesNotMatch("PulseMCP & Smithery listings", OBSOLETE_LINK);
  assert.doesNotMatch("Hosted MCP: https://intel.twzrd.xyz/mcp", OBSOLETE_MENTION);
});

test("no tracked file links to the shut-down Smithery proxy or runs its CLI", () => {
  const files = trackedText();
  assert.ok(files.length > 200, `read a real set of files (${files.length})`);
  assert.deepEqual(hitsFor(files, OBSOLETE_LINK), []);
});

test("no README names Smithery or run.tools", () => {
  // README.publish.md is the README eliza-plugin-source packs into its tarball.
  const readmes = trackedText().filter(([rel]) => /(^|\/)readme(\.[\w-]+)?\.md$/i.test(rel));
  assert.ok(readmes.some(([rel]) => rel === "twzrd-mcp-server/README.md"));
  assert.ok(readmes.some(([rel]) => rel === "eliza-plugin-source/README.publish.md"));
  assert.deepEqual(hitsFor(readmes, OBSOLETE_MENTION), []);
});

test("twzrd-mcp-server names its MCP Registry server", () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, "twzrd-mcp-server/package.json"), "utf8"));
  assert.equal(pkg.mcpName, "xyz.twzrd/twzrd-mcp");
});
