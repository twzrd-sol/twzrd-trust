import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { names, cards, source, queryFor, json } from './catalog.mjs'
import { census } from './inventory.mjs'
import { withServer } from './stdio.mjs'
import { checkInputs, inspect, invoke, save, replay, controls } from './proof.mjs'
import { decide, parseOrder } from './decision.mjs'

export async function build(dir) {
  checkInputs()
  mkdirSync(dir) // never replace an existing run
  const home = mkdtempSync(join(tmpdir(), 'last-take-box-'))
  try {
    const staging = join(home, 'pack'),
      output = join(home, 'box'),
      share = join(home, 'share')
    mkdirSync(staging)
    for (const key of cards) writeFileSync(join(staging, key + '.md'), source(key))
    const configFile = join(home, 'box.json')
    save(configFile, {
      grokHome: home,
      output,
      agents: ['reader'],
      agentId: 'reader',
      autoRebuild: false,
      scopes: {
        files: { roots: [staging] },
        skills: { roots: [] },
        memory: { roots: [] },
        transcripts: { roots: [] },
      },
    })
    invoke(home, 'box', ['build', '--config', configFile])
    const result = JSON.parse(
      invoke(home, 'box', [
        'export',
        '--config',
        configFile,
        '--out',
        share,
        '--license',
        'Apache-2.0',
      ]),
    )
    assert(result.ok && result.images.length === 1 && result.images[0].scope === 'files')
    assert.deepEqual(result.findings, [])
    assert.deepEqual(result.overrides, [])
    const { sha256, stateRoot } = result.images[0]
    const image = join(dir, 'last-take.v5'),
      policyPath = join(dir, 'policy.json')
    copyFileSync(join(share, 'files.v5'), image)
    copyFileSync(join(output, 'policy.json'), policyPath)
    save(join(dir, 'pin.json'), { sha256, stateRoot })
    const imageReport = JSON.parse(invoke(home, 'cli', ['verify', image]))
    assert(imageReport.verified && imageReport.stateRoot === stateRoot)
    save(join(dir, 'image-verify.json'), imageReport)
    const ctx = inspect(dir)
    const config = join(home, 'reader.json')
    const auditDir = join(home, 'audit')
    mkdirSync(auditDir)
    save(config, {
      agentId: 'reader',
      auditDir,
      mounts: [
        {
          id: 'files',
          path: image,
          sha256,
          stateRoot,
          policyPath,
          agents: ['reader'],
          principal: 'box:reader',
        },
      ],
    })
    const receipts = {}
    await withServer(config, home, async (tool) => {
      const verified = await tool('knolo_verify', { imageId: 'files' })
      assert.equal(verified.results.length, 1)
      const m = verified.results[0]
      assert(m.valid && m.byteSha256 === sha256 && m.stateRoot === stateRoot)
      save(join(dir, 'mount-verify.json'), verified)
      for (const name of names) {
        const result = await tool('knolo_search', { query: queryFor(name), limit: 8 })
        assert.equal(result.receipts.length, 1)
        assert.equal(result.hits.length, 2)
        const { receiptId, planRoot, resultRoot } = result.receipts[0]
        assert.match(receiptId, /^qr_[0-9a-f]{24}$/)
        const full = {}
        for (const key of [name, 'contract']) {
          const objectId = ctx.byName[key].id
          const hit = result.hits.find((h) => h.objectId === objectId)
          assert(hit && hit.stateRoot === stateRoot && hit.imageId === 'files')
          assert(
            hit.receiptId === receiptId &&
              hit.planRoot === planRoot &&
              hit.resultRoot === resultRoot,
          )
          const obj = await tool('knolo_get', { imageId: 'files', objectId, stateRoot })
          assert(
            obj.objectId === objectId && obj.stateRoot === stateRoot && obj.kind === 'chunk',
          )
          assert.equal(obj.content, ctx.byName[key].content)
          assert.equal(hit.excerpt, obj.content)
          full[key] = obj.content
        }
        receipts[name] = {
          receiptId,
          decision: decide(parseOrder(full[name])),
          planRoot,
          resultRoot,
        }
      }
    })
    const reports = {}
    for (const name of names) {
      const path = join(dir, name)
      mkdirSync(path)
      const receipt = join(path, 'receipt.json')
      const run = receipts[name]
      const answer = JSON.parse(
        invoke(home, 'cli', [
          'receipt',
          'export',
          run.receiptId,
          '--config',
          config,
          '--out',
          receipt,
        ]),
      )
      assert(answer.ok && answer.action === 'export')
      const proof = replay(dir, home, name, ctx, true)
      assert.deepEqual(proof.decision, run.decision)
      assert.equal(proof.planRoot, run.planRoot)
      assert.equal(proof.resultRoot, run.resultRoot)
      assert.equal(json(receipt).receipt.receiptId, run.receiptId)
      reports[name] = proof
    }
    save(join(dir, 'controls.json'), controls(reports))
    save(join(dir, 'inventory.json'), census())
    return ctx.pin
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dir = process.argv[2]
    ? resolve(process.argv[2])
    : join(mkdtempSync(join(tmpdir(), 'last-take-')), 'run')
  console.log(JSON.stringify({ dir, pin: await build(dir) }, null, 2))
}
