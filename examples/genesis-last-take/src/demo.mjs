import { census } from './inventory.mjs'
import { names, source } from './catalog.mjs'
import { decide, parseOrder } from './decision.mjs'

console.log('GENESIS   /   LAST TAKE     Synthetic inbox · local decision replay')
console.log('Order      Verdict       Met   Failed   Worst-case reads   Read first')
for (const name of names) {
  const row = decide(parseOrder(source(name)))
  console.log(
    name.padEnd(10),
    row.verdict.padEnd(12),
    String(row.met).padStart(4),
    String(row.not_met).padStart(8),
    String(row.reads).padStart(12),
    '         ',
    row.best.join(' or ') || 'stop',
  )
}
const main = decide(parseOrder(source('juniper')))
console.log('\nJuniper · two possible closing program files')
for (const [outcome, example] of Object.entries(main.witness))
  console.log(example.program.file, ' + ', example.clean.file, ' => ', outcome)
console.log('Both histories fit the same evidence. Restore P3 first. Counts are not odds.')
console.log('Run npm run verify to replay the Knolo receipts.')
const stats = census()
console.log('\nCobalt / Saffron · same files, opposite verdicts')
console.log('Reversing clean uploads changes the final pair from B+B to B+A.')
console.log(JSON.stringify(stats, null, 2))
