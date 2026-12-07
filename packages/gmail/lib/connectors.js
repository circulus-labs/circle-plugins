// Connector access from inside the agent container. The Circle gateway holds the OAuth grant;
// this asks its agent entry (the same internal address agent-host dials) for a short-lived
// access token and keeps it in memory only.
import { readFileSync } from 'node:fs'

/** Raised for connector states the model should relay to the user. */
export class ConnectorUnavailable extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

/** How long the connected list (with the user's tool policies) is reused. Policy checks before a call fetch it fresh. */
const LIST_TTL_MS = 5_000
const TOKEN_MARGIN_MS = 2 * 60_000

/**
 * The gateway's agent entry, from the container's environment: `CIRCLE_CONNECTORS_URL`, or the
 * origin of `CIRCLE_GATEWAY_URL` (ws://gateway:8081/v1/agent -> http://gateway:8081). The agent
 * credential comes from `CIRCLE_AGENT_TOKEN` or `CIRCLE_AGENT_TOKEN_FILE`, read when needed.
 * Returns undefined outside a Circle deployment.
 */
export function gatewayFromEnv(env = process.env, fetchImpl = globalThis.fetch) {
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
  return new GatewayConnectors(base.replace(/\/+$/, ''), credential, fetchImpl)
}

export class GatewayConnectors {
  constructor(base, credential, fetchImpl = globalThis.fetch, now = Date.now) {
    this.base = base
    this.credential = credential
    this.fetch = fetchImpl
    this.now = now
    this.listed = undefined
    this.tokens = new Map()
  }

  /**
   * Connected connectors by id: `{ account, scopes, tools }`, where `tools` maps a tool name to
   * the user's policy (allow / ask / deny). Cached briefly unless `fresh`. Never throws: an
   * unreachable gateway means the last known list (or none).
   */
  async connected(signal, { fresh = false } = {}) {
    const now = this.now()
    if (!fresh && this.listed && now - this.listed.at < LIST_TTL_MS) return this.listed.byId
    let byId = this.listed?.byId ?? new Map()
    try {
      const res = await this.call('GET', '/v1/agent/connectors', signal)
      if (res.ok) {
        const body = await res.json()
        byId = new Map((body.connectors ?? []).map(c => [c.id, { account: c.account, scopes: c.scopes ?? [], tools: c.tools ?? {}, ...(c.watch ? { watch: c.watch } : {}) }]))
        if (body.model?.provider && body.model?.model) this.model = body.model
      }
    } catch (error) {
      if (signal?.aborted) throw error
    }
    this.listed = { at: now, byId }
    return byId
  }

  /** One connected connector, or undefined. */
  async connector(id, signal, options) {
    return (await this.connected(signal, options)).get(id)
  }

  async isConnected(id, signal) {
    return (await this.connected(signal)).has(id)
  }

  /** A usable access token for `id`, or ConnectorUnavailable with a message for the model. */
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
    if (body.error === 'not_connected') {
      throw new ConnectorUnavailable('not_connected', `${id} is not connected. Ask the user to connect it in Circle: Settings → Connectors.`)
    }
    if (body.error === 'reauth_required') {
      throw new ConnectorUnavailable('reauth_required', `Access to ${id} has expired or was revoked. Ask the user to reconnect it in Circle: Settings → Connectors.`)
    }
    throw new ConnectorUnavailable('gateway', `The Circle gateway could not provide ${id} access: ${body.message ?? body.error ?? `HTTP ${res.status}`}`)
  }

  /** The model the user chose in Circle (for the mail watch), as of the last listing. */
  chosenModel() {
    return this.model
  }

  /** Reports one mail-watch check: `{ error }` or `{ alerts }`. Throws when the gateway refuses it. */
  async reportCheck(id, body, signal) {
    const res = await this.call('POST', `/v1/agent/connectors/${encodeURIComponent(id)}/check`, signal, body)
    if (!res.ok) throw new Error(`the Circle gateway refused the check report: HTTP ${res.status}`)
    return res.json()
  }

  /** The user's open 目标 and tasks (for same-day clashes); empty when the gateway has none or refuses. */
  async reminders(signal) {
    try {
      const res = await this.call('GET', '/v1/agent/reminders', signal)
      if (!res.ok) return []
      const body = await res.json()
      return Array.isArray(body?.reminders) ? body.reminders : []
    } catch {
      return []
    }
  }

  /** Drops a cached token the provider refused (e.g. revoked meanwhile). */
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
