// The user's settings for this plugin in Circle (Settings → 插件): the plugin can be turned off, and
// each tool set to `allow`, `ask` or `deny`, like a connector's tools. The gateway keeps them
// (`GET /v1/agent/plugins`); this module reads them and enforces them in dsh:
//   - a plugin that is off, or a tool set to `deny`, is not offered to the model at all;
//   - `ask` is always an approval card with a plain description;
//   - `allow` runs a read tool directly and sends a write or delete tool through the Auto review,
//     the same as before the setting existed, so a suspicious call can still become a card.
// Outside Circle (no gateway in the environment) nothing changes: every tool is offered and runs
// as dsh decides.
//
// The same file is in packages/papers/lib, packages/reminders/lib and packages/feeds/lib (no shared
// package until the plugin dependency question is settled; see the repo README). Keep the copies identical.
import { readFileSync } from 'node:fs'

/** How long the settings are reused for deciding which tools to offer. Checks right before a call fetch them fresh. */
const SETTINGS_TTL_MS = 5_000

/**
 * The gateway's agent entry from the container's environment, like the other plugins:
 * `CIRCLE_CONNECTORS_URL`, or the origin of `CIRCLE_GATEWAY_URL`; the agent credential from
 * `CIRCLE_AGENT_TOKEN` or `CIRCLE_AGENT_TOKEN_FILE`. Undefined outside a Circle deployment.
 */
export function pluginSettingsFromEnv(env = process.env, fetchImpl = globalThis.fetch, now = Date.now) {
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
  return new PluginSettings(base.replace(/\/+$/, ''), credential, fetchImpl, now)
}

export class PluginSettings {
  constructor(base, credential, fetchImpl = globalThis.fetch, now = Date.now) {
    this.base = base
    this.credential = credential
    this.fetch = fetchImpl
    this.now = now
    this.cached = undefined
  }

  /**
   * One plugin's settings, `{ enabled, tools: { name: policy } }`, or undefined if the gateway has
   * never answered (an older gateway, or not reachable yet). Never throws: an unreachable gateway
   * means the last known settings.
   */
  async plugin(id, signal, { fresh = false } = {}) {
    const now = this.now()
    if (fresh || !this.cached || now - this.cached.at >= SETTINGS_TTL_MS) {
      let byId = this.cached?.byId
      try {
        const res = await this.fetch(`${this.base}/v1/agent/plugins`, { headers: { authorization: `Bearer ${this.credential()}` }, signal })
        if (res.ok) byId = new Map(((await res.json()).plugins ?? []).map(p => [p.id, { enabled: p.enabled !== false, tools: p.tools ?? {} }]))
      } catch (error) {
        if (signal?.aborted) throw error
      }
      this.cached = { at: now, byId }
    }
    return this.cached.byId?.get(id)
  }
}

/**
 * Enforces the user's settings for one plugin. `tools` maps each tool name to
 * `{ title, access: 'read' | 'write' | 'delete', defaultPolicy }`, matching the gateway's catalog;
 * `describe(exec)` may give the approval card a more specific reason than the tool's title.
 * Returns `register`, a drop-in for `ctx.tools.register` that offers a tool only when allowed.
 */
export function enforcePluginSettings(ctx, { id, label, tools, settings, describe }) {
  if (!settings) return { register: definition => ctx.tools.register(definition) }

  /** Before the gateway first answers, the defaults apply. */
  const decide = async (tool, signal, fresh) => {
    const plugin = await settings.plugin(id, signal, { fresh })
    return { enabled: plugin?.enabled ?? true, policy: plugin?.tools?.[tool] ?? tools[tool].defaultPolicy }
  }

  const when =
    tool =>
    async ({ signal } = {}) => {
      const { enabled, policy } = await decide(tool, signal, false)
      return enabled && policy !== 'deny'
    }

  const gate = async (exec, next) => {
    const spec = tools[exec.name]
    if (!spec) return next()
    let decision
    try {
      decision = await decide(exec.name, exec.signal, true)
    } catch {
      return { kind: 'cancel' }
    }
    if (!decision.enabled) return { kind: 'deny', reason: `The user has turned off ${label} in Circle (Settings → 插件).` }
    if (decision.policy === 'deny') return { kind: 'deny', reason: `The user has turned off ${exec.name} in Circle (Settings → 插件 → ${label}).` }
    if (decision.policy === 'ask') {
      let reason = spec.title
      try {
        reason = (await describe?.(exec)) || spec.title
      } catch {
        // keep the title
      }
      return { kind: 'ask', reason }
    }
    return spec.access === 'read' ? { kind: 'allow' } : next()
  }

  // The gate has to run before the Auto review, which prepends itself when its plugin starts —
  // possibly later than this one. Sessions are created only after start-up, so (re)installing the
  // gate at the front whenever an agent is created puts it ahead of Auto for every call.
  let removeGate
  const installGate = () => {
    removeGate?.()
    removeGate = ctx.on('tools/pre-execute', gate, { prepend: true })
  }
  installGate()
  ctx.on('agent/created', installGate)

  return {
    register: definition => {
      if (!tools[definition.name]) throw new Error(`${definition.name} is missing from the plugin's TOOLS table`)
      return ctx.tools.register(definition, { when: when(definition.name) })
    },
  }
}
