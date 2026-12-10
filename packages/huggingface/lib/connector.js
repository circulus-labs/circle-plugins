// The part every token connector (GitHub, Notion, Hugging Face) shares: finding the Circle
// gateway, getting the user's personal token from it, offering a tool only while the connector is
// connected and the user has not set it to `deny`, and the `tools/pre-execute` gate that applies
// the user's per-tool policy ahead of the Auto review (like the Gmail connector):
//   - read tools the user allows run without review;
//   - write tools the user allows still go through Auto;
//   - `ask` is always an approval card with a plain description; `deny` refuses the call.
//
// The same file is in packages/github, packages/notion and packages/huggingface (no shared package
// until the plugin dependency question is settled; see the repo README). Keep the copies identical.
import { readFileSync } from 'node:fs'

export class ConnectorUnavailable extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

/** An HTTP error from the provider's API, with the status for callers that care (401: token refused). */
export class ApiError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

const LIST_TTL_MS = 5_000
const TOKEN_MARGIN_MS = 2 * 60_000

/** The gateway's agent entry from the environment (see gmail/lib/connectors.js); undefined outside Circle. */
export function gatewayFromEnv(env = process.env, fetchImpl = globalThis.fetch, now = Date.now) {
  let base = env.CIRCLE_CONNECTORS_URL?.trim()
  if (!base && env.CIRCLE_GATEWAY_URL) {
    const url = new URL(env.CIRCLE_GATEWAY_URL)
    url.protocol = url.protocol === 'wss:' ? 'https:' : 'http:'
    base = url.origin
  }
  if (!base) return undefined
  const credential = () => {
    if (env.CIRCLE_AGENT_TOKEN) return env.CIRCLE_AGENT_TOKEN
    if (env.CIRCLE_AGENT_TOKEN_FILE) return readFileSync(env.CIRCLE_AGENT_TOKEN_FILE, 'utf8').trim()
    return ''
  }
  return new Gateway(base.replace(/\/+$/, ''), credential, fetchImpl, now)
}

export class Gateway {
  constructor(base, credential, fetchImpl = globalThis.fetch, now = Date.now) {
    this.base = base
    this.credential = credential
    this.fetch = fetchImpl
    this.now = now
    this.listed = undefined
    this.tokens = new Map()
  }

  /** Connected connectors by id: `{ account, tools }` (tool name -> the user's policy). Never throws. */
  async connected(signal, { fresh = false } = {}) {
    const now = this.now()
    if (!fresh && this.listed && now - this.listed.at < LIST_TTL_MS) return this.listed.byId
    let byId = this.listed?.byId ?? new Map()
    try {
      const res = await this.call('GET', '/v1/agent/connectors', signal)
      if (res.ok) {
        const body = await res.json()
        byId = new Map((body.connectors ?? []).map(c => [c.id, { account: c.account, tools: c.tools ?? {} }]))
      }
    } catch (error) {
      if (signal?.aborted) throw error
    }
    this.listed = { at: now, byId }
    return byId
  }

  async connector(id, signal, options) {
    return (await this.connected(signal, options)).get(id)
  }

  /** The user's token for `id`, or ConnectorUnavailable with a message for the model. */
  async token(id, signal) {
    const cached = this.tokens.get(id)
    if (cached && cached.expiresAt - this.now() > TOKEN_MARGIN_MS) return cached
    let res
    try {
      res = await this.call('POST', `/v1/agent/connectors/${encodeURIComponent(id)}/token`, signal)
    } catch (error) {
      if (signal?.aborted) throw error
      throw new ConnectorUnavailable('unreachable', `The Circle gateway is unreachable right now (${error.message}); try again later.`)
    }
    const body = await res.json().catch(() => ({}))
    if (res.ok && body.accessToken) {
      this.tokens.set(id, body)
      return body
    }
    this.tokens.delete(id)
    this.listed = undefined
    if (body.error === 'not_connected') throw new ConnectorUnavailable('not_connected', `${id} is not connected. Ask the user to connect it in Circle: Settings → Connectors.`)
    if (body.error === 'reauth_required') throw new ConnectorUnavailable('reauth_required', `Access to ${id} stopped working. Ask the user to reconnect it in Circle: Settings → Connectors.`)
    throw new ConnectorUnavailable('gateway', `The Circle gateway could not provide ${id} access: ${body.message ?? body.error ?? `HTTP ${res.status}`}`)
  }

  forget(id) {
    this.tokens.delete(id)
  }

  call(method, path, signal, body) {
    return this.fetch(`${this.base}${path}`, {
      method,
      headers: { authorization: `Bearer ${this.credential()}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
    })
  }
}

const text = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: String(value) }],
}

/**
 * Registers a token connector's tools. `tools` is the plugin's TOOLS table (`access`,
 * `defaultPolicy`, matching the gateway's catalog); each definition's `run(args, token, signal,
 * account)` does the work; `describe(name, args)` words the approval card. `guide(account)` goes
 * into the system prompt while the connector is connected.
 */
export function connectorPlugin(ctx, { id, label, tools, definitions, describe, guide, guideOrder = 9600, gateway }) {
  const policyOf = async (tool, signal, fresh = false) => {
    const connector = await gateway.connector(id, signal, { fresh })
    return { connector, policy: connector?.tools?.[tool] ?? tools[tool].defaultPolicy }
  }
  const when =
    tool =>
    async ({ signal }) => {
      const { connector, policy } = await policyOf(tool, signal)
      return connector !== undefined && policy !== 'deny'
    }

  for (const definition of definitions) {
    const { run, ...rest } = definition
    ctx.tools.register(
      {
        output: text,
        timeoutMs: 60_000,
        ...(tools[definition.name].access === 'read' ? { isConcurrencySafe: () => true } : {}),
        ...rest,
        execute: async (args, exec) => {
          try {
            const attempt = async () => {
              const { accessToken, account } = await gateway.token(id, exec.signal)
              return run(args ?? {}, accessToken, exec.signal, account)
            }
            try {
              return await attempt()
            } catch (error) {
              if (!(error instanceof ApiError) || error.status !== 401) throw error
              gateway.forget(id)
              return await attempt().catch(again => {
                if (again instanceof ApiError && again.status === 401) {
                  throw new Error(`${label} refused the user's token (it may have expired or been revoked). Ask the user to paste a new one in Circle: Settings → Connectors → ${label}.`)
                }
                throw again
              })
            }
          } catch (error) {
            if (error instanceof ConnectorUnavailable || error instanceof ApiError) throw new Error(error.message)
            throw error
          }
        },
      },
      { when: when(definition.name) },
    )
  }

  if (guide) {
    ctx.systemPrompt?.section({
      name: `circle-${id}:guide`,
      order: guideOrder,
      interpolate: false,
      text: () => {
        const connected = gateway.listed?.byId?.get(id)
        return connected ? guide(connected.account) : ''
      },
    })
  }

  const gate = async (exec, next) => {
    const spec = tools[exec.name]
    if (!spec) return next()
    let policy
    try {
      ;({ policy } = await policyOf(exec.name, exec.signal, true))
    } catch {
      return { kind: 'cancel' }
    }
    if (policy === 'deny') return { kind: 'deny', reason: `The user has turned off ${exec.name} in Circle (Settings → Connectors → ${label}).` }
    if (policy === 'ask') return { kind: 'ask', reason: describe?.(exec.name, exec.arguments ?? {}) ?? exec.name }
    return spec.access === 'read' ? { kind: 'allow' } : next()
  }
  // Ahead of the Auto review, which prepends itself later (see the Gmail plugin).
  let removeGate
  const installGate = () => {
    removeGate?.()
    removeGate = ctx.on('tools/pre-execute', gate, { prepend: true })
  }
  installGate()
  ctx.on('agent/created', installGate)
  return { gate }
}

// ---------------------------------------------------------------- small helpers

export function requireString(args, key) {
  const value = args?.[key]
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${key} must be a non-empty string`)
  return value.trim()
}

export function optionalString(args, key) {
  const value = args?.[key]
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

export function clampInt(value, min, max, fallback) {
  return Number.isInteger(value) ? Math.min(Math.max(value, min), max) : fallback
}

/** Cuts long text for the model, saying so. */
export function clip(value, max) {
  const s = String(value ?? '')
  return s.length > max ? `${s.slice(0, max)}\n…[cut at ${max} characters]` : s
}

/** `2026-12-09T10:00:00Z` -> `2026-12-09 10:00`. */
export function shortTime(iso) {
  return typeof iso === 'string' ? iso.replace('T', ' ').replace(/:\d\d(\.\d+)?Z$/, ' UTC') : ''
}

/** Plain JSON over fetch with an API's headers; throws ApiError with the provider's message. */
export async function requestJson(http, url, { method = 'GET', headers = {}, body, signal, what }) {
  let res
  try {
    res = await http(url, {
      method,
      headers: { ...headers, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000),
    })
  } catch (error) {
    if (signal?.aborted) throw error
    throw new ApiError(0, `${what} is unreachable: ${error.message}`)
  }
  const raw = await res.text()
  let data
  try {
    data = raw ? JSON.parse(raw) : undefined
  } catch {
    data = raw
  }
  if (!res.ok) throw new ApiError(res.status, `${what} answered HTTP ${res.status}: ${data?.message ?? data?.error ?? (typeof data === 'string' ? data.slice(0, 200) : '')}`.trim())
  return { data, headers: res.headers }
}
