import { verifyKnoloReceiptBundleV1, openKnowledgeImageV5 } from '@knolo/core'
import { sha256Hex } from '../node_modules/@knolo/core/dist/utils/sha256.js'
import { census, inventory } from '../src/inventory.mjs'
import { parseOrder, decide, histories, labels, values } from '../src/decision.mjs'

const $ = (id) => document.getElementById(id)
const { names, pin, image, records } = JSON.parse($('data').textContent)
const bytes = Uint8Array.from(atob(image), (ch) => ch.charCodeAt(0))
const title = (s) => s.charAt(0).toUpperCase() + s.slice(1)
const display = { met: 'Met', not_met: 'Not met', unresolved: 'Unresolved' }
const fmt = (s) =>
  s === '-' ? 'Empty' : s[0] + ' · ' + (s.endsWith('480000') ? '480,000' : '479,999')
const text = (id, s) => {
  $(id).textContent = s
}
function requireThat(ok) {
  if (!ok) throw Error('Unexpected evidence or citation')
}

function replay(index) {
  const { raw, cite } = records[index]
  const bundle = JSON.parse(raw),
    r = bundle.receipt
  const check = verifyKnoloReceiptBundleV1(bundle, bytes)
  requireThat(check.ok && check.integrity === 'record-and-replay' && check.decision === 'allow')
  requireThat(check.byteSha256 === pin.sha256 && check.stateRoot === pin.stateRoot)
  requireThat(
    cite.version === 'knolo-verified-answer-v1' &&
      cite.pack.stateRoot === pin.stateRoot &&
      cite.pack.byteSha256 === pin.sha256 &&
      cite.bundleSha256 === 'sha256-' + sha256Hex(new TextEncoder().encode(raw)),
  )
  requireThat(
    r.query === names[index] + ' OR spliceprotocol' &&
      r.hitCount === 2 &&
      r.returned.length === 2,
  )
  const img = openKnowledgeImageV5(bytes)
  function load(key) {
    const hit = r.returned.find(
      (h) => img.getObject(h.objectId)?.meta.path === 'pack/' + key + '.md',
    )
    requireThat(hit && r.authorization.allowedHits.some((h) => h.objectId === hit.objectId))
    const obj = img.getObject(hit.objectId)
    requireThat(hit.start === 0 && hit.end === obj.bytes.length && obj.kind === 'chunk')
    return new TextDecoder().decode(obj.bytes)
  }
  const order = parseOrder(load(names[index]))
  requireThat(order.order === names[index])
  return { order, contract: load('contract'), check, cite, query: r.query }
}

let index = 0,
  checked,
  current,
  choice,
  base,
  review
const lane = (i) => (i < 3 ? 'program' : 'clean')
const original = (i) => base[lane(i)][i % 3]
const slot = (i) => current[lane(i)][i % 3]
function cellButton(i, txt, sub, classes, active) {
  const el = document.createElement(active ? 'button' : 'div')
  el.className = 'cell ' + classes
  const label = document.createElement('span')
  label.textContent = txt
  el.append(label)
  if (sub) {
    const note = document.createElement('small')
    note.textContent = sub
    el.append(note)
  }
  if (active) {
    el.ariaLabel = 'Inspect ' + labels[i]
    el.onclick = () => {
      choice = i
      render()
      $('actions').firstChild?.focus()
    }
  }
  $('grid').append(el)
}
function action(label, fn) {
  const el = document.createElement('button')
  el.textContent = label
  el.onclick = fn
  $('actions').append(el)
}
function render() {
  const d = decide(current)
  const hypothetical = labels.some((_, i) => slot(i) !== original(i))
  $('reset').disabled = !hypothetical && choice === undefined
  text('number', String(index + 1).padStart(2, '0') + ' / 09')
  text('total', current.uploads + ' certified upload' + (current.uploads === 1 ? '' : 's'))
  text('claim', '“' + current.claim + '”')
  $('grid').innerHTML =
    '<div></div><div class="hd">Open</div><div class="hd">Middle</div><div class="hd">Close</div>'
  for (let i = 0; i < 6; i++) {
    if (i % 3 === 0) {
      const lbl = document.createElement('div')
      lbl.className = 'rowname'
      lbl.textContent = title(lane(i))
      $('grid').append(lbl)
    }
    const v = slot(i)
    const active = v === '?' && d.reads > 0 && !!d.cost[labels[i]]
    const guided = choice === undefined ? d.best.includes(labels[i]) : choice === i
    const classes =
      (v === '?' ? 'unknown ' : v === '-' ? 'empty ' : '') +
      (guided ? 'opt ' : '') +
      (v !== original(i) ? 'restored' : '')
    cellButton(
      i,
      v === '-' ? '—' : v[0],
      v === '?' ? labels[i] : v === '-' ? '' : fmt(v).slice(4),
      classes,
      active,
    )
  }
  text('state', hypothetical ? 'Simulated verdict' : 'Delivery verdict')
  text('verdict', display[d.verdict])
  $('verdict').className = d.verdict
  $('pass').style.width = (100 * d.met) / d.histories + '%'
  $('counts').innerHTML = '<span>' + d.met + ' pass</span><span>' + d.not_met + ' fail</span>'
  const reasons = {
    matching_edits: 'Both final files match on edit and length.',
    short_file: 'A final file falls one frame short. The earlier version cannot replace it.',
    absent_lane: 'At least one mix is missing. One upload cannot fill both lanes.',
    split_edit: 'The final files have different edit letters.',
  }
  const why = d.reads
    ? 'The same inbox permits both outcomes. A verified query alone cannot settle this order.'
    : Object.keys(d.reasons).length === 1
      ? reasons[Object.keys(d.reasons)[0]]
      : 'Every possible history breaks at least one requirement.'
  text(
    'why',
    d.histories + ' possible ' + (d.histories === 1 ? 'history. ' : 'histories. ') + why,
  )
  const focus = choice ?? labels.indexOf(d.best[0])
  const headline = d.reads ? 'Read ' + d.best.join(' or ') + ' first' : 'Stop here'
  const cost = d.reads
    ? Object.entries(d.cost)
        .map(([k, v]) => k + ' → ' + v)
        .join('   /   ') + '  ·  worst-case reads'
    : 'No additional records could change this verdict.'
  $('readout').replaceChildren()
  const b = document.createElement('b')
  b.textContent = headline
  $('readout').append(b, cost)
  $('actions').replaceChildren()
  if (choice !== undefined) {
    text('try', 'Simulate a read of ' + labels[focus])
    text('explain', 'Choose any reply consistent with the buyer’s count.')
    const possible = new Set(histories(current).map((r) => r.cells[focus]))
    for (const value of values)
      if (possible.has(value))
        action(fmt(value), () => {
          current[lane(focus)][focus % 3] = value
          choice = undefined
          render()
        })
  } else if (d.reads) {
    text('try', index === 0 ? 'Change one frame' : 'Try two possible histories')
    text(
      'explain',
      index === 0
        ? 'Simulate the closing program file at P3. The original receipt stays fixed.'
        : 'Fill every gap in two ways, or select an unreadable cell above to inspect it.',
    )
    for (const [k, v] of Object.entries(d.witness)) {
      action(index === 0 ? fmt(v.cells[2]) : 'Show ' + display[k].toLowerCase(), () => {
        if (index === 0) current.program[2] = v.cells[2]
        else {
          current.program = v.cells.slice(0, 3)
          current.clean = v.cells.slice(3)
        }
        render()
      })
    }
  } else {
    text('try', hypothetical ? 'What changed?' : 'Evidence is sufficient')
    text(
      'explain',
      hypothetical
        ? 'Only the simulated cells changed. The original query still verifies.'
        : 'The inbox and total already determine the outcome.',
    )
    if (hypothetical) action('Restore original', () => select(index))
    action('Next order →', () => select(index + 1))
  }
  text('examples', JSON.stringify(d, null, 2))
}
function select(i) {
  index = (i + names.length) % names.length
  $('order').value = String(index)
  review = checked[index]
  base = review.order
  current = structuredClone(base)
  choice = undefined
  text('short', review.check.receiptId.slice(0, 11) + '…  ✓')
  text(
    'scope',
    'The receipt covers the original inbox and contract. The GENESIS checker evaluates delivery separately. A simulation adds hypothetical evidence outside the receipt.',
  )
  text('rule', review.contract)
  text(
    'report',
    JSON.stringify(
      { query: review.query, verification: review.check, citation: review.cite },
      null,
      2,
    ),
  )
  text('checked', '')
  render()
}
function fail(e) {
  $('review').hidden = true
  text('integrity', 'Check failed')
  $('integrity').className = 'mono'
  text('message', 'Stopped. ' + e.message)
}
try {
  checked = names.map((name, i) => replay(i))
  text('integrity', '9 / 9 queries verified')
  $('integrity').classList.add('ok')
  names.forEach((name, i) => $('order').add(new Option(title(name), String(i))))
  $('prev').onclick = () => select(index - 1)
  $('next').onclick = () => select(index + 1)
  $('order').onchange = (e) => select(Number(e.target.value))
  $('reset').onclick = () => select(index)
  $('replay').onclick = () => {
    try {
      const result = replay(index)
      text(
        'checked',
        'Verified locally. Original verdict is ' +
          display[decide(result.order).verdict].toLowerCase() +
          '.',
      )
    } catch (e) {
      fail(e)
    }
  }
  $('tamper').onclick = () => {
    const copy = JSON.parse(records[index].raw)
    copy.receipt.query = 'changed query'
    try {
      verifyKnoloReceiptBundleV1(copy, bytes)
    } catch {
      text('checked', 'Altered query rejected. The original receipt is intact.')
      return
    }
    fail(Error('Modified copy unexpectedly passed.'))
  }
  const twins = ['cobalt', 'saffron'].map((n) => checked[names.indexOf(n)].order)
  const bag = (r) => JSON.stringify(inventory([...r.program, ...r.clean]))
  requireThat(
    bag(twins[0]) === bag(twins[1]) && decide(twins[0]).verdict !== decide(twins[1]).verdict,
  )
  for (const order of twins) {
    $(order.order).onclick = () => {
      select(names.indexOf(order.order))
      document.querySelector('.switcher').scrollIntoView({ block: 'start' })
    }
  }
  const stats = census()
  const num = (x) => x.toLocaleString('en-US')
  text(
    'census',
    'Across all ' +
      num(stats.histories) +
      ' complete histories, a checker that accepts any matching pair approves ' +
      num(stats.anyMatchingPair.approved) +
      '. Of those, ' +
      num(stats.anyMatchingPair.falseApprovals) +
      ' approvals are wrong. Without sequence, ' +
      num(stats.withoutSequence.unresolved) +
      ' of ' +
      num(stats.inventories) +
      ' distinct inventories permit opposite verdicts. These counts describe this synthetic model only.',
  )
  select(0)
  $('review').hidden = false
} catch (e) {
  fail(e)
}
