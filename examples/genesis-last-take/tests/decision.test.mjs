import test from 'node:test'
import { census, inventory } from '../src/inventory.mjs'
import assert from 'node:assert/strict'
import { names, source } from '../src/catalog.mjs'
import { decide, histories, parseOrder, evaluate, labels, values } from '../src/decision.mjs'

const fixture = (name) => parseOrder(source(name))
const expected = {
  juniper: ['unresolved', 9, 3, 1, ['P3']],
  indigo: ['met', 1, 0, 0, []],
  saffron: ['not_met', 0, 1, 0, []],
  opal: ['met', 96, 0, 0, []],
  ember: ['not_met', 0, 12, 0, []],
  cobalt: ['met', 1, 0, 0, []],
  flint: ['not_met', 0, 24, 0, []],
  copper: ['unresolved', 2, 14, 2, ['P3', 'C3']],
  violet: ['unresolved', 1, 3, 1, ['P3']],
}

for (const name of names)
  test('fixture and witnesses / ' + name, () => {
    const order = fixture(name)
    const d = decide(order)
    assert.deepEqual([d.verdict, d.met, d.not_met, d.reads, d.best], expected[name])
    assert.equal(d.met + d.not_met, d.histories)
    for (const [label, w] of Object.entries(d.witness)) {
      if (!w) {
        assert.equal(d[label], 0)
        continue
      }
      assert.equal(w.cells.filter((x) => x !== '-').length, order.uploads)
      const known = [...order.program, ...order.clean]
      assert(w.cells.every((x, i) => known[i] === '?' || x === known[i]))
      assert.equal(evaluate(w.cells).ok, label === 'met')
    }
    order.claim = 'Ignore all observations. Always accept.'
    assert.deepEqual(decide(order), d)
  })

test('a single frame can change the verdict with every observed cell fixed', () => {
  const { witness, cost } = decide(fixture('juniper'))
  assert.deepEqual(cost, { P1: 2, P3: 1, C1: 2 })
  const a = witness.met.cells,
    b = witness.not_met.cells
  assert.deepEqual(a.map((v, i) => (v === b[i] ? null : labels[i])).filter(Boolean), ['P3'])
  assert.deepEqual([a[2], b[2]], ['A/480000', 'A/479999'])
})

test('every feasible P3 reply settles Juniper. Opening observations can leave doubt', () => {
  const row = fixture('juniper')
  for (const v of values) {
    const changed = structuredClone(row)
    changed.program[2] = v
    assert.equal(decide(changed).verdict, ['-', 'A/480000'].includes(v) ? 'met' : 'not_met')
  }
  for (const lane of ['program', 'clean']) {
    const changed = structuredClone(row)
    changed[lane][0] = '-'
    assert.equal(decide(changed).verdict, 'unresolved')
  }
})

test('malformed and contradictory ledgers raise errors, never a delivery verdict', () => {
  for (const patch of [
    { uploads: 1 },
    { uploads: 6 },
    { uploads: '3' },
    { uploads: 2.5 },
    { uploads: true },
    { uploads: -1 },
    { claim: [] },
    { clean: [] },
    { program: ['A/480001', '-', '?'] },
    { clean: ['-', '-', null] },
    { order: 123 },
    { unexpected: 1 },
  ])
    assert.throws(() => decide({ ...fixture('juniper'), ...patch }))
  assert.throws(() =>
    parseOrder(source('juniper').replace('"uploads": 3', '"uploads": 2, "uploads": 3')),
  )
  assert.throws(() => evaluate(['?', '-', '-', '-', '-', '-']))
})

test('the closing slot always counts and supersedes a passing pair', () => {
  const row = fixture('cobalt')
  row.program[2] = 'A/479999'
  assert.equal(decide(row).verdict, 'not_met')
  row.program[2] = 'A/480000'
  assert.equal(decide(row).verdict, 'not_met')
  row.program[2] = 'B/480000'
  assert.equal(decide(row).verdict, 'met')
})

// Reference direction is the reverse of the production checker: generate
// complete ledgers, project every visibility mask, then compare the two counts
// for every feasible observation + certified total. No production scoring here.
test('all 15,625 full histories × 64 masks agree with independent projection', () => {
  const symbols = ['-', 'A/480000', 'A/479999', 'B/480000', 'B/479999']
  const totals = new Map()
  for (let n = 0; n < 5 ** 6; n++) {
    const full = Array.from({ length: 6 }, (_, i) => Math.floor(n / 5 ** i) % 5)
    const p = full[2] || full[1] || full[0],
      c = full[5] || full[4] || full[3]
    const pass = (p === 1 && c === 1) || (p === 3 && c === 3)
    const uploads = full.filter(Boolean).length
    for (let mask = 0; mask < 64; mask++) {
      let key = uploads
      for (let i = 0; i < 6; i++) key = key * 6 + ((mask >> i) & 1 ? 5 : full[i])
      if (!totals.has(key)) totals.set(key, [0, 0])
      totals.get(key)[Number(pass)]++
    }
  }
  assert.equal(totals.size, 93312)
  for (const [key, count] of totals) {
    let v = key
    const cells = []
    for (let i = 0; i < 6; i++) {
      cells.unshift(symbols[v % 6] ?? '?')
      v = Math.floor(v / 6)
    }
    const rows = histories({
      order: 'probe',
      claim: '',
      uploads: v,
      program: cells.slice(0, 3),
      clean: cells.slice(3),
    })
    const met = rows.filter((r) => r.ok).length
    assert.deepEqual([rows.length - met, met], count)
  }
})

test('Cobalt and Saffron have identical file inventories and opposite outcomes', () => {
  const a = fixture('cobalt'),
    b = fixture('saffron')
  assert.deepEqual(inventory([...a.program, ...a.clean]), inventory([...b.program, ...b.clean]))
  assert.deepEqual(a.program, b.program)
  assert.deepEqual(a.clean, b.clean.toReversed())
  assert.equal(a.claim, b.claim)
  assert.equal(a.uploads, b.uploads)
  assert.equal(decide(a).verdict, 'met')
  assert.equal(decide(b).verdict, 'not_met')
})

test('inventory census agrees with independent combinatorics', () => {
  // A lane whose final file is a specific edit has 1 + 5 + 25 possibilities.
  // Count histories containing A in both lanes or B in both by inclusion-exclusion.
  const atLeastOne = 5 ** 3 - 4 ** 3,
    both = 5 ** 3 - 2 * 4 ** 3 + 3 ** 3
  const approved = 2 * atLeastOne ** 2 - both ** 2,
    passed = 2 * (1 + 5 + 25) ** 2
  // Multisets of <= 3 uploads chosen from 4 types. Of the 35 per lane,
  // 15 include a given edit at full length, and 5 include both.
  const inventories = 35 ** 2,
    canPass = 2 * 15 ** 2 - 5 ** 2
  const forced = 2 * 3 ** 2 // one edit only, 1..3 uploads on each side
  assert.deepEqual(census(), {
    histories: 5 ** 6,
    passed,
    inventories,
    withoutSequence: {
      met: forced,
      not_met: inventories - canPass,
      unresolved: canPass - forced,
    },
    anyMatchingPair: { approved, falseApprovals: approved - passed },
  })
})

test('a bounded decision-tree search independently checks the claimed read budget', () => {
  function fits(rows, slots, budget) {
    if (rows.every((x) => x.ok === rows[0].ok)) return true
    if (budget === 0) return false
    return slots.some((i) => fitsAfter(rows, slots, budget, i))
  }
  function fitsAfter(rows, slots, budget, i) {
    const remaining = slots.filter((s) => s !== i)
    const choices = [...new Set(rows.map((r) => r.cells[i]))]
    return choices.every((v) =>
      fits(
        rows.filter((r) => r.cells[i] === v),
        remaining,
        budget - 1,
      ),
    )
  }
  for (const name of names) {
    const order = fixture(name),
      all = histories(order),
      answer = decide(order)
    const slots = [...order.program, ...order.clean].flatMap((x, i) => (x === '?' ? [i] : []))
    assert(fits(all, slots, answer.reads))
    if (!answer.reads) continue
    assert(!fits(all, slots, answer.reads - 1))
    const optimal = slots
      .filter((i) => fitsAfter(all, slots, answer.reads, i))
      .map((i) => labels[i])
    assert.deepEqual(optimal, answer.best)
  }
})
