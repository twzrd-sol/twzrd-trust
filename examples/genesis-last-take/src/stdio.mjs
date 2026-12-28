// Local newline-delimited JSON-RPC. One outstanding request at a time.
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { once } from 'node:events'

export const bin = (pkg, name) =>
  fileURLToPath(new URL(`../node_modules/@knolo/${pkg}/bin/${name}.mjs`, import.meta.url))

export function environment(home) {
  return {
    HOME: home,
    USERPROFILE: home,
    PATH: process.env.PATH,
    LANG: 'en_US.UTF-8',
    TZ: 'UTC',
    ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}),
  }
}

export async function withServer(config, home, run) {
  const child = spawn(process.execPath, [bin('mcp', 'knolo-mcp'), '--config', config], {
    cwd: home,
    env: environment(home),
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let id = 0,
    stderr = ''
  child.stderr.on('data', (d) => {
    stderr += d
  })
  const closed = once(child, 'close')
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const timeout = setTimeout(() => child.kill(), 90_000)
  function send(message) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
  }
  async function request(method, params) {
    send({ id: ++id, method, params })
    for (;;) {
      const { value, done } = await lines.next()
      if (done) throw Error('MCP stopped: ' + stderr)
      const response = JSON.parse(value)
      if (!Object.hasOwn(response, 'id')) continue
      if (response.id !== id || response.error || response.result?.isError)
        throw Error('MCP refused ' + method + ' ' + value)
      return response.result
    }
  }
  try {
    await request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'last-take-review', version: '1.0.0' },
    })
    send({ method: 'notifications/initialized' })
    return await run(
      async (name, args = {}) =>
        (await request('tools/call', { name, arguments: args })).structuredContent,
    )
  } finally {
    child.stdin.end()
    await closed
    clearTimeout(timeout)
  }
}
