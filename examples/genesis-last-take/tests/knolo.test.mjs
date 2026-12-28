import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { archive, bind, inspect, invoke, save } from '../src/proof.mjs'
import { verify } from '../src/verify.mjs'
import { names, json } from '../src/catalog.mjs'
import { build } from '../src/build.mjs'

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'last-take-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('reverify every archived receipt, citation and independent report with the pinned CLI', () => {
  const result = verify()
  assert.equal(result.queries, 9)
  assert.deepEqual(result.controls, {
    wrongOrderRejected: 72,
    wrongVerdictRejected: 18,
    correctAccepted: 9,
  })
})

test('all 72 genuine but misplaced receipts fail the order binding', () => {
  const context = inspect(archive)
  for (const name of names) {
    const dir = join(archive, name)
    const args = [
      context,
      readFileSync(join(dir, 'receipt.json')),
      json(join(dir, 'verify.json')),
      json(join(dir, 'cite.json')),
    ]
    assert.equal(bind(name, ...args).decision.order, name)
    for (const other of names)
      if (name !== other) assert.throws(() => bind(other, ...args), /different order query/)
  }
})

test('right order with wrong citation is rejected', () => {
  const dir = join(archive, 'juniper')
  assert.throws(
    () =>
      bind(
        'juniper',
        inspect(archive),
        readFileSync(join(dir, 'receipt.json')),
        json(join(dir, 'verify.json')),
        json(join(archive, 'indigo', 'cite.json')),
      ),
    assert.AssertionError,
  )
})

test('CLI refuses a changed receipt and a changed image for both verify and cite', (t) => {
  const home = scratch(t)
  const original = join(archive, 'juniper', 'receipt.json'),
    image = join(archive, 'last-take.v5')
  const copy = json(original)
  copy.receipt.query = 'indigo OR spliceprotocol'
  const wrong = join(home, 'wrong.json')
  save(wrong, copy)
  const changed = readFileSync(image)
  changed[changed.length - 1] ^= 1
  const corrupt = join(home, 'changed.v5')
  writeFileSync(corrupt, changed)
  for (const [bundle, pack] of [
    [wrong, image],
    [original, corrupt],
  ]) {
    for (const action of ['verify', 'cite']) {
      assert.throws(
        () => invoke(home, 'cli', ['receipt', action, bundle, '--pack', pack]),
        (e) =>
          e.status > 0 &&
          !e.stdout.trim() &&
          /digest|mismatch|match|valid|image|receipt/i.test(e.stderr),
      )
    }
  }
})

test('fresh Box build, MCP reads and CLI round trip reproduce every stable field', async (t) => {
  const dir = join(scratch(t), 'fresh')
  const pin = await build(dir)
  assert.deepEqual(pin, json(join(archive, 'pin.json')))
  assert.deepEqual(
    readFileSync(join(dir, 'last-take.v5')),
    readFileSync(join(archive, 'last-take.v5')),
  )
  for (const name of names)
    assert.deepEqual(
      json(join(dir, name, 'report.json')),
      json(join(archive, name, 'report.json')),
    )
  await assert.rejects(() => build(dir), { code: 'EEXIST' })
})
