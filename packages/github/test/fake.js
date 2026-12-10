// A small stand-in for dsh's plugin context and the Circle gateway, for the connector tests.
// The same file is in the github, notion, huggingface and recap test folders.

export function fakeCtx() {
  const tools = new Map()
  const handlers = new Map()
  const sections = []
  return {
    tools: {
      register(def, options = {}) {
        tools.set(def.name, { ...def, when: options.when })
        return () => tools.delete(def.name)
      },
      get: name => tools.get(name),
    },
    systemPrompt: { section: s => sections.push(s) },
    on(event, fn) {
      const list = handlers.get(event) ?? []
      list.unshift(fn)
      handlers.set(event, list)
      return () => handlers.set(event, (handlers.get(event) ?? []).filter(f => f !== fn))
    },
    effect: fn => fn(),
    logger: () => ({ info() {}, warn() {}, debug() {} }),
    registered: tools,
    sections,
    /** Runs the tools/pre-execute gate the way dsh would, `next` meaning "on to the Auto review". */
    gate(exec) {
      const [first] = handlers.get('tools/pre-execute') ?? []
      return first ? first(exec, async () => ({ kind: 'auto' })) : { kind: 'auto' }
    },
    async call(name, args = {}) {
      const tool = tools.get(name)
      if (!tool) throw new Error(`no tool ${name}`)
      return tool.execute(args, { signal: new AbortController().signal, callId: 'c1', name, arguments: JSON.stringify(args) })
    },
  }
}

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

/**
 * A fetch that plays the Circle gateway (connectors, tokens, plugins) and, through `routes`, the
 * provider's API: `routes` maps "METHOD url-prefix" to a function `(url, init) => [status, body]`.
 * Every request lands in `calls`.
 */
export function fakeFetch({ connectors = [], plugins = [], token = 'test-token', routes = {}, gateway = {} } = {}) {
  const calls = []
  const fetch = async (input, init = {}) => {
    const url = String(input)
    const method = init.method ?? 'GET'
    calls.push({ method, url, headers: init.headers ?? {}, body: init.body })
    if (url.startsWith('http://gw.test')) {
      const path = url.slice('http://gw.test'.length)
      const custom = gateway[`${method} ${path.split('?')[0]}`]
      if (custom) return json(...custom(init))
      if (path === '/v1/agent/connectors') return json(200, { connectors, model: { provider: 'fake', model: 'm' } })
      if (path === '/v1/agent/plugins') return json(200, { plugins })
      const tok = /^\/v1\/agent\/connectors\/([\w-]+)\/token$/.exec(path)
      if (tok && method === 'POST') {
        return connectors.some(c => c.id === tok[1])
          ? json(200, { accessToken: token, expiresAt: Date.now() + 3600_000, account: connectors.find(c => c.id === tok[1]).account })
          : json(409, { error: 'not_connected' })
      }
      return json(404, { error: 'not found' })
    }
    const key = Object.keys(routes)
      .filter(k => {
        const [m, prefix] = k.split(' ')
        return m === method && url.startsWith(prefix)
      })
      .sort((a, b) => b.length - a.length)[0]
    if (!key) return json(404, { message: `no fake for ${method} ${url}` })
    const answer = routes[key](url, init)
    if (answer instanceof Response) return answer
    return json(...answer)
  }
  return { fetch, calls }
}

export const ENV = { CIRCLE_CONNECTORS_URL: 'http://gw.test', CIRCLE_AGENT_TOKEN: 'agent-cred' }
