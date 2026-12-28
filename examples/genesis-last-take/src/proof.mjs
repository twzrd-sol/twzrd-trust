import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync, readdirSync, lstatSync } from 'node:fs'
import { join } from 'node:path'
import { openKnowledgeImageV5 } from '@knolo/core'
import { root, hash, json, queryFor, cards, names, chunk } from './catalog.mjs'
import { bin, environment } from './stdio.mjs'
import { parseOrder, decide } from './decision.mjs'

export const archive = join(root, 'evidence')
export const save = (file, data) =>
  writeFileSync(file, JSON.stringify(data, null, 2) + '\n', { flag: 'wx' })
export function invoke(home, pkg, args) {
  const cmd = pkg === 'box' ? 'knolo-box' : 'knolo'
  return execFileSync(process.execPath, [bin(pkg, cmd), ...args], {
    encoding: 'utf8',
    cwd: home,
    env: environment(home),
    timeout: 30000,
    stdio: 'pipe',
  })
}

export function checkInputs() {
  const input = json(join(root, 'inputs.json'))
  const files = [...cards.map((n) => 'pack/' + n + '.md'), 'package.json', 'package-lock.json']
  assert(lstatSync(join(root, 'pack')).isDirectory())
  assert.deepEqual(readdirSync(join(root, 'pack')).sort(), cards.map((n) => n + '.md').sort())
  assert.deepEqual(Object.keys(input).sort(), files.sort())
  for (const name of files) {
    const path = join(root, name)
    assert(lstatSync(path).isFile())
    assert.equal(hash(readFileSync(path)), input[name], name + ' differs from pinned source')
  }
}

export function inspect(dir) {
  checkInputs()
  const pin = json(join(dir, 'pin.json'))
  const bytes = readFileSync(join(dir, 'last-take.v5'))
  assert.equal(hash(bytes), pin.sha256)
  const image = openKnowledgeImageV5(bytes)
  assert.equal(image.stateRoot, pin.stateRoot)
  const objects = image.materialize().objects
  assert.equal(objects.length, cards.length)
  const byName = {}
  for (const name of cards) {
    const obj = objects.find((x) => x.meta.path === 'pack/' + name + '.md')
    assert.equal(obj?.kind, 'chunk')
    assert.equal(obj.meta.scope, 'files')
    const content = Buffer.from(obj.bytes).toString('utf8')
    assert.equal(content, chunk(name))
    byName[name] = { id: obj.id, content }
  }
  return { pin, byName }
}

// Precondition: Knolo verified and cited these exact bundle bytes. This layer
// independently checks that the query and full objects support THIS order.
export function bind(name, context, bundleBytes, verification, citation) {
  const { pin, byName } = context
  assert(names.includes(name))
  const { receipt, pack } = JSON.parse(bundleBytes)
  assert.equal(verification.ok, true)
  assert.equal(verification.receiptId, receipt.receiptId)
  assert.equal(verification.decision, 'allow')
  assert.equal(verification.integrity, 'record-and-replay')
  assert.equal(verification.principal, 'box:reader')
  assert.deepEqual(pack, { byteSha256: pin.sha256, stateRoot: pin.stateRoot })
  assert.deepEqual(citation, {
    version: 'knolo-verified-answer-v1',
    bundleSha256: 'sha256-' + hash(bundleBytes),
    pack,
  })
  assert.equal(receipt.query, queryFor(name), 'different order query')
  assert.equal(receipt.imageId, 'files')
  assert.equal(receipt.hitCount, 2)
  const expected = [byName[name], byName.contract]
  const ids = expected.map((x) => x.id).sort()
  for (const hits of [
    receipt.authorization.allowedHits,
    receipt.queryResult.hits,
    receipt.returned,
  ])
    assert.deepEqual(hits.map((x) => x.objectId).sort(), ids, 'unexpected objects')
  for (const obj of expected) {
    const range = receipt.returned.find((x) => x.objectId === obj.id)
    assert.deepEqual(range, { objectId: obj.id, start: 0, end: Buffer.byteLength(obj.content) })
  }
  const order = parseOrder(byName[name].content)
  assert.equal(order.order, name)
  return {
    query: receipt.query,
    orderObject: byName[name].id,
    contractObject: byName.contract.id,
    planRoot: receipt.queryResult.planRoot,
    resultRoot: receipt.queryResult.resultRoot,
    decision: decide(order),
  }
}

export function replay(dir, home, name, context, write = false) {
  const base = join(dir, name)
  const file = join(base, 'receipt.json')
  const out = {}
  for (const action of ['verify', 'cite']) {
    const stdout = invoke(home, 'cli', [
      'receipt',
      action,
      file,
      '--pack',
      join(dir, 'last-take.v5'),
    ])
    const path = join(base, action + '.json')
    if (write) writeFileSync(path, stdout, { flag: 'wx' })
    else assert.deepEqual(JSON.parse(stdout), json(path))
    out[action] = JSON.parse(stdout)
  }
  const report = bind(name, context, readFileSync(file), out.verify, out.cite)
  if (write) save(join(base, 'report.json'), report)
  else assert.deepEqual(report, json(join(base, 'report.json')))
  return report
}

export function assess(entry, name, claim) {
  if (entry.decision.order !== name || entry.query !== queryFor(name)) return 'wrong_order'
  return entry.decision.verdict === claim ? 'supported' : 'unsupported_verdict'
}

export function controls(reports) {
  const result = { wrongOrderRejected: 0, wrongVerdictRejected: 0, correctAccepted: 0 }
  for (const name of names) {
    const claim = reports[name].decision.verdict
    for (const other of names) {
      if (name === other) continue
      assert.equal(assess(reports[other], name, claim), 'wrong_order')
      result.wrongOrderRejected++
    }
    for (const v of ['met', 'not_met', 'unresolved']) {
      const ok = v === claim
      assert.equal(assess(reports[name], name, v), ok ? 'supported' : 'unsupported_verdict')
      result[ok ? 'correctAccepted' : 'wrongVerdictRejected']++
    }
  }
  return result
}
