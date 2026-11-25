// In a Circle agent container, the library is mirrored to the Circle gateway so the client's
// 文献 panel can list papers, show PDFs and read notes and translations, also while the agent is
// away. The workspace stays the source of truth (pdftotext needs the files); the mirror is
// best effort: a failed push is logged and retried by the next full sync (on start, or the next
// change), and never fails a tool call.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * The gateway's agent entry from the container's environment, like @circle/dsh-reminders:
 * `CIRCLE_CONNECTORS_URL`, or the origin of `CIRCLE_GATEWAY_URL`; the agent credential from
 * `CIRCLE_AGENT_TOKEN` or `CIRCLE_AGENT_TOKEN_FILE`. Undefined outside a Circle deployment.
 */
export function gatewayMirrorFromEnv(env = process.env, fetchImpl = globalThis.fetch, log) {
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
  return new GatewayMirror(base.replace(/\/+$/, ''), credential, fetchImpl, log)
}

const KIND = { notes: 'note', translations: 'translation' }

export class GatewayMirror {
  constructor(base, credential, fetchImpl = globalThis.fetch, log = () => {}) {
    this.base = base
    this.credential = credential
    this.fetch = fetchImpl
    this.log = log
  }

  /**
   * A paper's details, then its PDF unless the gateway already has this one: the answer to the
   * details carries the SHA-256 of the PDF it holds. Nothing is remembered here, so a restarted
   * dsh (every abort is one) costs one small request per paper, not a re-upload.
   * Returns whether the PDF was sent.
   */
  async paper(library, entry) {
    const held = await this.call('PUT', `/v1/agent/papers/${entry.id}`, JSON.stringify(paperInput(entry)), 'application/json')
    if (held?.sha256 && held.sha256 === entry.sha256) return false
    await this.call('PUT', `/v1/agent/papers/${entry.id}/pdf`, readFileSync(library.pdfPath(entry)), 'application/pdf')
    return true
  }

  /** A note or translation, its whole text. `kind` is the library folder: notes | translations. */
  async document(library, kind, name) {
    const content = readFileSync(join(library.dir, kind, name), 'utf8')
    const title = content.split('\n', 1)[0].replace(/^#\s*/, '').trim() || name.replace(/\.md$/, '')
    await this.call('PUT', `/v1/agent/papers/documents/${KIND[kind]}/${encodeURIComponent(name)}`, JSON.stringify({ title, content }), 'application/json')
  }

  /** Everything in the library. Returns how many items failed. */
  async syncAll(library) {
    let failed = 0
    for (const entry of library.entries()) {
      try {
        await this.paper(library, entry)
      } catch (error) {
        failed += 1
        this.log(`mirroring ${entry.id} failed: ${error.message}`)
      }
    }
    for (const doc of library.documents()) {
      try {
        await this.document(library, doc.kind, doc.name)
      } catch (error) {
        failed += 1
        this.log(`mirroring ${doc.kind}/${doc.name} failed: ${error.message}`)
      }
    }
    return failed
  }

  async call(method, path, body, type) {
    let res
    try {
      res = await this.fetch(`${this.base}${path}`, {
        method,
        headers: { authorization: `Bearer ${this.credential()}`, 'content-type': type },
        body,
        signal: AbortSignal.timeout(120_000),
      })
    } catch (error) {
      throw new Error(`the Circle gateway is unreachable (${error.message})`)
    }
    const answer = await res.json().catch(() => ({}))
    if (res.ok) return answer
    if (res.status === 404 && !answer.error) throw new Error('this Circle gateway does not keep papers yet; it needs an update')
    throw new Error(`the Circle gateway refused: ${answer.message ?? answer.error ?? `HTTP ${res.status}`}`)
  }
}

export function paperInput(entry) {
  return {
    title: entry.title,
    ...(entry.authors?.length ? { authors: entry.authors } : {}),
    ...(entry.year ? { year: entry.year } : {}),
    source: entry.source ?? '',
    pages: entry.pages ?? 0,
    ...(entry.addedAt ? { addedAt: Date.parse(entry.addedAt) } : {}),
  }
}
