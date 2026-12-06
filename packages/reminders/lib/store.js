// Where the reminders live. Both stores speak the Circle gateway's reminder shape
// (`@circle/protocol` Reminder / ReminderInput), so the tools do not care which one they have.
//
// - GatewayStore: inside a Circle agent container. The gateway keeps the list (devices can read
//   and tick it off while the agent is away) and fires timed reminders back to the agent.
// - FileStore: plain dsh, anywhere else. A JSON file; nothing fires on its own.
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export class StoreError extends Error {}

/**
 * The gateway's agent entry from the container's environment, like @circle/dsh-gmail:
 * `CIRCLE_CONNECTORS_URL`, or the origin of `CIRCLE_GATEWAY_URL`; the agent credential from
 * `CIRCLE_AGENT_TOKEN` or `CIRCLE_AGENT_TOKEN_FILE`. Undefined outside a Circle deployment.
 */
export function gatewayStoreFromEnv(env = process.env, fetchImpl = globalThis.fetch) {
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
  return new GatewayStore(base.replace(/\/+$/, ''), credential, fetchImpl)
}

export class GatewayStore {
  /** Circle tells the agent when a timed reminder comes due. */
  fires = true

  constructor(base, credential, fetchImpl = globalThis.fetch) {
    this.base = base
    this.credential = credential
    this.fetch = fetchImpl
  }

  async list(signal) {
    return (await this.call('GET', '/v1/agent/reminders', undefined, signal)).reminders
  }

  create(input, signal) {
    return this.call('POST', '/v1/agent/reminders', input, signal)
  }

  update(id, patch, signal) {
    return this.call('PATCH', `/v1/agent/reminders/${encodeURIComponent(id)}`, patch, signal)
  }

  async remove(id, signal) {
    await this.call('DELETE', `/v1/agent/reminders/${encodeURIComponent(id)}`, undefined, signal)
  }

  async call(method, path, body, signal) {
    let res
    try {
      res = await this.fetch(`${this.base}${path}`, {
        method,
        headers: { authorization: `Bearer ${this.credential()}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
      })
    } catch (error) {
      if (signal?.aborted) throw error
      throw new StoreError(`The Circle gateway is unreachable right now (${error.message}); try again later.`)
    }
    const answer = await res.json().catch(() => ({}))
    if (res.ok) return answer
    if (res.status === 404 && answer.error === 'not_found') throw new StoreError(answer.message ?? 'no such reminder')
    if (res.status === 404) throw new StoreError('This Circle gateway does not keep reminders yet; it needs an update.')
    throw new StoreError(`The Circle gateway refused: ${answer.message ?? answer.error ?? `HTTP ${res.status}`}`)
  }
}

/** Reminders in one JSON file, written atomically. Same rules as the gateway, minus firing. */
export class FileStore {
  fires = false

  constructor(path, now = Date.now) {
    this.path = path
    this.now = now
  }

  async list() {
    const all = this.read()
    const open = all.filter(r => !r.completed).sort((a, b) => a.createdAt - b.createdAt)
    const done = all.filter(r => r.completed).sort((a, b) => b.completedAt - a.completedAt)
    return [...open, ...done.slice(0, 200)]
  }

  async create(input) {
    const now = this.now()
    const reminder = {
      id: `rem_${randomUUID().replaceAll('-', '').slice(0, 16)}`,
      title: input.title,
      ...(input.notes ? { notes: input.notes } : {}),
      ...(input.dueDate ? { dueDate: input.dueDate } : {}),
      ...(input.dueAt ? { dueAt: input.dueAt } : {}),
      completed: input.completed === true,
      ...(input.completed === true ? { completedAt: now } : {}),
      createdAt: now,
      updatedAt: now,
      createdBy: 'agent',
      ...(input.task ? { task: input.task } : {}),
      ...(input.repeat ? { repeat: input.repeat } : {}),
    }
    this.write([...this.read(), reminder])
    return reminder
  }

  async update(id, patch) {
    const all = this.read()
    const at = all.findIndex(r => r.id === id)
    if (at < 0) throw new StoreError(`reminder ${id} does not exist`)
    const now = this.now()
    const next = { ...all[at], updatedAt: now }
    const set = (key, value) => (value === undefined || value === null ? delete next[key] : (next[key] = value))
    if (patch.title !== undefined) next.title = patch.title
    if (patch.notes !== undefined) set('notes', patch.notes)
    if (patch.dueDate !== undefined) {
      set('dueDate', patch.dueDate)
      if (patch.dueDate !== null) delete next.dueAt
    }
    if (patch.dueAt !== undefined) {
      set('dueAt', patch.dueAt)
      if (patch.dueAt !== null) delete next.dueDate
    }
    if (patch.completed !== undefined && patch.completed !== next.completed) {
      next.completed = patch.completed
      set('completedAt', patch.completed ? now : undefined)
    }
    if (patch.task !== undefined) set('task', patch.task)
    if (patch.repeat !== undefined) set('repeat', patch.repeat)
    if (patch.dueDate && patch.repeat === undefined) delete next.repeat
    all[at] = next
    this.write(all)
    return next
  }

  async remove(id) {
    const all = this.read()
    const rest = all.filter(r => r.id !== id)
    if (rest.length === all.length) throw new StoreError(`reminder ${id} does not exist`)
    this.write(rest)
  }

  read() {
    try {
      const data = JSON.parse(readFileSync(this.path, 'utf8'))
      return Array.isArray(data?.reminders) ? data.reminders : []
    } catch (error) {
      if (error.code === 'ENOENT') return []
      throw new StoreError(`could not read the reminders file ${this.path}: ${error.message}`)
    }
  }

  write(reminders) {
    mkdirSync(dirname(this.path), { recursive: true })
    const tmp = `${this.path}.${process.pid}.tmp`
    writeFileSync(tmp, `${JSON.stringify({ reminders }, null, 2)}\n`)
    renameSync(tmp, this.path)
  }
}
