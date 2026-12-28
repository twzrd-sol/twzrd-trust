import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { census } from './inventory.mjs'
import { names, json } from './catalog.mjs'
import { archive, controls, inspect, invoke, replay } from './proof.mjs'

export function verify(dir = archive) {
  const home = mkdtempSync(join(tmpdir(), 'last-take-replay-'))
  try {
    const context = inspect(dir)
    assert.deepEqual(context.pin, json(join(archive, 'pin.json')))
    const image = JSON.parse(invoke(home, 'cli', ['verify', join(dir, 'last-take.v5')]))
    assert.equal(image.verified, true)
    assert.deepEqual(image, json(join(dir, 'image-verify.json')))
    assert.deepEqual(json(join(dir, 'mount-verify.json')).results, [
      {
        imageId: 'files',
        byteSha256: context.pin.sha256,
        stateRoot: context.pin.stateRoot,
        commitDigest: image.commitDigest,
        valid: true,
      },
    ])
    const reports = {}
    for (const name of names) {
      reports[name] = replay(dir, home, name, context)
      assert.deepEqual(
        json(join(dir, name, 'receipt.json')).policy,
        json(join(dir, 'policy.json')),
      )
    }
    const score = controls(reports)
    assert.deepEqual(score, json(join(dir, 'controls.json')))
    assert.deepEqual(census(), json(join(dir, 'inventory.json')))
    return { pin: context.pin, queries: names.length, controls: score }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  console.log(
    JSON.stringify(verify(process.argv[2] ? resolve(process.argv[2]) : archive), null, 2),
  )
