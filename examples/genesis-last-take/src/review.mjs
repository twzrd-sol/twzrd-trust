// Self-contained local review. All receipt and image bytes are embedded verbatim.
import { buildSync } from 'esbuild'
import { join } from 'node:path'
import { readFileSync, writeFileSync } from 'node:fs'
import { root, read, names, json } from './catalog.mjs'
import { archive, inspect } from './proof.mjs'
inspect(archive)
const dataset = {
  names,
  pin: json(join(archive, 'pin.json')),
  image: readFileSync(join(archive, 'last-take.v5')).toString('base64'),
  records: names.map((n) => ({
    raw: read(join(archive, n, 'receipt.json')),
    cite: json(join(archive, n, 'cite.json')),
  })),
}
const js = buildSync({
  entryPoints: [join(root, 'ui', 'main.mjs')],
  bundle: true,
  write: false,
  platform: 'browser',
  format: 'iife',
  minify: true,
  target: 'es2022',
  legalComments: 'inline',
}).outputFiles[0].text
const safe = (text) => text.replaceAll('<', '\\u003c')
const html = read(join(root, 'ui', 'template.html'))
  .replace('<!--style-->', () => '<style>' + read(join(root, 'ui', 'review.css')) + '</style>')
  .replace(
    '<!--data-->',
    () =>
      '<script type="application/json" id="data">' +
      safe(JSON.stringify(dataset)) +
      '</script>',
  )
  .replace(
    '<!--runtime-->',
    () => '<script>' + js.replace(/<\/script/gi, '<\\/script') + '</script>',
  )
  .replace(
    '<!--license-->',
    () =>
      read(join(root, 'NOTICE')) + '\n' + read(join(root, 'LICENSE')).replaceAll('<', '&lt;'),
  )
writeFileSync(join(root, 'Last-Take.html'), html)
