import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { createHash } from 'node:crypto'

export const root = fileURLToPath(new URL('../', import.meta.url))
export const names = [
  'juniper',
  'indigo',
  'saffron',
  'opal',
  'ember',
  'cobalt',
  'flint',
  'copper',
  'violet',
]
export const cards = ['contract', ...names]
export const queryFor = (name) => name + ' OR spliceprotocol'
export const read = (path) => readFileSync(path, 'utf8')
export const json = (path) => JSON.parse(read(path))
export const hash = (data) => createHash('sha256').update(data).digest('hex')
export const source = (name) => read(join(root, 'pack', name + '.md'))
export function chunk(name) {
  const text = source(name)
  return `source: pack/${name}.md\nlocator: lines 1-${text.split('\n').length}\n\n${text.trim()}`
}
