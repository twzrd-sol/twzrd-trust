// Pure, finite contract. Slots 0..2 are program, 3..5 are clean.
export const values = Object.freeze(['-', 'A/480000', 'A/479999', 'B/480000', 'B/479999'])
export const labels = Object.freeze(['P1', 'P2', 'P3', 'C1', 'C2', 'C3'])

function check(condition, message) {
  if (!condition) throw new Error(message)
}

export function parseOrder(markdown) {
  const body = markdown.split('```json\n')
  check(body.length === 2 && body[1].trim().endsWith('\n```'), 'one JSON object required')
  const text = body[1].trim().slice(0, -4)
  const order = JSON.parse(text)
  check(JSON.stringify(order, null, 2) === text, 'noncanonical order or duplicate key')
  validate(order)
  return order
}

export function validate(order) {
  check(
    order &&
      typeof order === 'object' &&
      Object.keys(order).sort().join() === 'claim,clean,order,program,uploads',
    'bad fields',
  )
  check(typeof order.order === 'string' && /^[a-z]{3,24}$/.test(order.order), 'bad order')
  check(typeof order.claim === 'string', 'bad claim')
  check(
    Number.isInteger(order.uploads) && order.uploads >= 0 && order.uploads <= 6,
    'bad count',
  )
  for (const lane of [order.program, order.clean]) {
    check(Array.isArray(lane) && lane.length === 3, 'three slots required per lane')
    for (const cell of lane) check(cell === '?' || values.includes(cell), 'invalid cell')
  }
}

export function evaluate(cells) {
  check(
    Array.isArray(cells) && cells.length === 6 && [...cells].every((x) => values.includes(x)),
    'incomplete history',
  )
  const last = (start) => {
    for (let i = start + 2; i >= start; --i) {
      if (cells[i] !== '-') return { slot: labels[i], file: cells[i] }
    }
    return null
  }
  const program = last(0),
    clean = last(3)
  let reason = 'matching_edits'
  if (!program || !clean) reason = 'absent_lane'
  else if ([program, clean].some((x) => x.file.split('/')[1] !== '480000'))
    reason = 'short_file'
  else if (program.file[0] !== clean.file[0]) reason = 'split_edit'
  return { program, clean, reason, ok: reason === 'matching_edits' }
}

export function histories(order) {
  validate(order)
  const cells = [...order.program, ...order.clean],
    out = []
  function fill(i, left) {
    if (left < 0 || left > cells.length - i) return
    if (i === cells.length) {
      out.push({ cells: [...cells], ...evaluate(cells) })
      return
    }
    const saved = cells[i]
    for (const v of saved === '?' ? values : [saved]) {
      cells[i] = v
      fill(i + 1, left - Number(v !== '-'))
    }
    cells[i] = saved
  }
  fill(0, order.uploads)
  check(out.length > 0, 'inconsistent buyer count')
  return out
}

function verdict(rows) {
  return rows.every((x) => x.ok) ? 'met' : rows.every((x) => !x.ok) ? 'not_met' : 'unresolved'
}

// Bellman's recurrence. A decision costs zero. A query costs one plus the
// most expensive feasible reply. A fixed cell cannot improve the bound.
function strategy(rows, indices, memo = new Map()) {
  const status = verdict(rows)
  if (status !== 'unresolved') return { reads: 0, best: [], cost: {}, status }
  const key = indices.join('') + ':' + rows.map((r) => r.cells.join('|')).join(';')
  if (memo.has(key)) return memo.get(key)
  const cost = {}
  for (const i of indices) {
    const groups = new Map()
    for (const r of rows) {
      const v = r.cells[i]
      if (!groups.has(v)) groups.set(v, [])
      groups.get(v).push(r)
    }
    if (groups.size < 2) continue
    const remaining = indices.filter((x) => x !== i)
    cost[labels[i]] =
      1 + Math.max(...[...groups.values()].map((g) => strategy(g, remaining, memo).reads))
  }
  const reads = Math.min(...Object.values(cost))
  check(Number.isFinite(reads), 'no distinguishing cell')
  const answer = {
    reads,
    best: Object.keys(cost).filter((k) => cost[k] === reads),
    cost,
    status,
  }
  memo.set(key, answer)
  return answer
}

export function decide(order) {
  const rows = histories(order)
  const indices = [...order.program, ...order.clean].flatMap((x, i) => (x === '?' ? [i] : []))
  const { status, reads, best, cost } = strategy(rows, indices)
  const met = rows.filter((r) => r.ok),
    failed = rows.filter((r) => !r.ok)
  const witness = { met: met[0] ?? null, not_met: failed[0] ?? null }
  // Prefer a pair that differs only in a single file length.
  if (met.length && failed.length) {
    const byCells = new Map(failed.map((r) => [r.cells.join('|'), r]))
    outer: for (const row of met)
      for (const i of indices) {
        if (!row.cells[i].endsWith('480000')) continue
        const candidate = [...row.cells]
        candidate[i] = candidate[i][0] + '/479999'
        const other = byCells.get(candidate.join('|'))
        if (other) {
          witness.met = row
          witness.not_met = other
          break outer
        }
      }
  }
  const reasons = {}
  for (const { reason } of rows) reasons[reason] = (reasons[reason] ?? 0) + 1
  return {
    order: order.order,
    verdict: status,
    histories: rows.length,
    met: met.length,
    not_met: failed.length,
    reasons,
    reads,
    best,
    cost,
    witness,
  }
}
