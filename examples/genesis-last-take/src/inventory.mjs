// A lossy handoff keeps each lane's multiset of files but drops arrival order.
// For each multiset, ask whether one delivery verdict is still defensible.
import { values, evaluate } from './decision.mjs'

export function inventory(cells) {
  const lane = (xs) => xs.filter((x) => x !== '-').sort()
  return [lane(cells.slice(0, 3)), lane(cells.slice(3))]
}

export function census() {
  const groups = new Map()
  let histories = 0,
    passed = 0,
    approved = 0,
    falseApprovals = 0
  for (const a of values)
    for (const b of values)
      for (const c of values)
        for (const d of values)
          for (const e of values)
            for (const f of values) {
              const cells = [a, b, c, d, e, f]
              const [p, q] = inventory(cells)
              const key = JSON.stringify([p, q])
              if (!groups.has(key)) groups.set(key, { pass: 0, fail: 0 })
              const group = groups.get(key)
              const ok = evaluate(cells).ok
              group[ok ? 'pass' : 'fail']++
              histories++
              passed += Number(ok)
              // Unsafe shortcut: accept if ANY pair of full-length files matches.
              if (p.some((x) => x.endsWith('/480000') && q.includes(x))) {
                approved++
                falseApprovals += Number(!ok)
              }
            }
  const tally = { met: 0, not_met: 0, unresolved: 0 }
  for (const { pass, fail } of groups.values())
    tally[pass && fail ? 'unresolved' : pass ? 'met' : 'not_met']++
  return {
    histories,
    passed,
    inventories: groups.size,
    withoutSequence: tally,
    anyMatchingPair: { approved, falseApprovals },
  }
}
