// The Circle gateway's agent entry for the 动态 feed (`@circle/protocol` FeedItem, FeedState,
// AgentHistoryResponse): post items and their pictures, read what is already there (with the user's
// likes and hides), report the plugin's work, and read the words of the conversation for USER.md.
import { readFileSync } from 'node:fs'

export class GatewayError extends Error {
  constructor(message, status) {
    super(message)
    this.status = status
  }
}

/**
 * The gateway's agent entry from the container's environment, like the other Circle plugins:
 * `CIRCLE_CONNECTORS_URL`, or the origin of `CIRCLE_GATEWAY_URL`; the agent credential from
 * `CIRCLE_AGENT_TOKEN` or `CIRCLE_AGENT_TOKEN_FILE`. Undefined outside a Circle deployment.
 */
export function feedsGatewayFromEnv(env = process.env, fetchImpl = globalThis.fetch) {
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
  return new FeedsGateway(base.replace(/\/+$/, ''), credential, fetchImpl)
}

export class FeedsGateway {
  constructor(base, credential, fetchImpl = globalThis.fetch) {
    this.base = base
    this.credential = credential
    this.fetch = fetchImpl
  }

  /** The feed's state plus the user's chosen model: `{ refreshing, lastRefreshAt?, refreshRequestedAt?, lastError?, profiledAt?, model }`. */
  state(signal) {
    return this.call('GET', '/v1/agent/feeds/state', undefined, signal)
  }

  /** Reports the plugin's work (`FeedStatePatch`); answers the new state. */
  report(patch, signal) {
    return this.call('PUT', '/v1/agent/feeds/state', patch, signal)
  }

  /** The newest items, hidden ones included (with `hidden`), newest first. */
  async recent(limit = 100, signal) {
    return (await this.call('GET', `/v1/agent/feeds?limit=${limit}`, undefined, signal)).items
  }

  /** Posts up to 30 items, the first is the newest; answers `{ items, created }` (a known link answers the existing item). */
  post(items, signal) {
    return this.call('POST', '/v1/agent/feeds', { items }, signal)
  }

  /** Stores an item's picture (PNG, JPEG, GIF or WebP, up to 3 MB). */
  putImage(id, bytes, signal) {
    return this.call('PUT', `/v1/agent/feeds/${encodeURIComponent(id)}/image`, bytes, signal)
  }

  /** User and assistant messages after `since` (an event seq), oldest first: `{ messages: [{ seq, time, role, text }], latestSeq }`. */
  history(since, limit, signal) {
    return this.call('GET', `/v1/agent/history?since=${since}&limit=${limit}`, undefined, signal)
  }

  /** The connected accounts (`[{ id, … }]`); the brief has a mail part only when Gmail is one. */
  async connectors(signal) {
    return (await this.call('GET', '/v1/agent/connectors', undefined, signal)).connectors ?? []
  }

  /** Mail alerts recorded since `since` (epoch ms), oldest first, each with `alertedAt`. */
  async mail(since, signal) {
    return (await this.call('GET', `/v1/agent/mail?since=${since}`, undefined, signal)).alerts ?? []
  }

  async call(method, path, body, signal) {
    const binary = body instanceof Uint8Array
    let res
    try {
      res = await this.fetch(`${this.base}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${this.credential()}`,
          ...(body === undefined ? {} : { 'content-type': binary ? 'application/octet-stream' : 'application/json' }),
        },
        ...(body === undefined ? {} : { body: binary ? body : JSON.stringify(body) }),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000),
      })
    } catch (error) {
      if (signal?.aborted) throw error
      throw new GatewayError(`The Circle gateway is unreachable right now (${error.message}); try again later.`)
    }
    const answer = await res.json().catch(() => ({}))
    if (res.ok) return answer
    if (res.status === 404 && (!answer.error || answer.error === 'not found')) throw new GatewayError('This Circle gateway has no 动态 feed yet; it needs an update.', 404)
    throw new GatewayError(`The Circle gateway refused: ${answer.message ?? answer.error ?? `HTTP ${res.status}`}`, res.status)
  }
}
