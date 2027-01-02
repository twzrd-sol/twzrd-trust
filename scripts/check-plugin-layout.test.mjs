import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const root = new URL('../', import.meta.url);
const read = path => readFileSync(new URL(path, root), 'utf8');

test('the plugin skill is byte-identical to the root SKILL.md', () => {
  assert.equal(read('skills/twzrd-trust/SKILL.md'), read('SKILL.md'));
});

test('both skill copies match the pinned Intel guide 1.15.2', () => {
  // Update this pin only when syncing both copies from https://intel.twzrd.xyz/skill.md.
  const expected = '36c32246e7e9cafdfb0a0f0ae5035da7feb79da7c76fcf1857a46fda0bc629c5';
  for (const path of ['SKILL.md', 'skills/twzrd-trust/SKILL.md']) {
    const bytes = readFileSync(new URL(path, root));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), expected, path);
  }
});

test('mcp.json points the plugin at the public intel MCP endpoint', () => {
  const config = JSON.parse(read('mcp.json'));
  assert.deepEqual(Object.keys(config.mcpServers), ['twzrd-intel']);
  assert.equal(config.mcpServers['twzrd-intel'].url, 'https://intel.twzrd.xyz/mcp');
});

test('plugin.json is a closed Agent Plugins manifest with a valid name', () => {
  const manifest = JSON.parse(read('plugin.json'));
  assert.equal(manifest.$schema, 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json');
  assert.match(manifest.name, /^[a-z0-9](?:[a-z0-9.-]{0,62}[a-z0-9])?$/);
  const allowed = new Set(['$schema', 'name', 'version', 'description', 'author', 'homepage', 'repository', 'license', 'keywords', 'extensions']);
  assert.deepEqual(Object.keys(manifest).filter(key => !allowed.has(key)), []);
});
