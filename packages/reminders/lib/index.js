// The user's reminders for dsh: a to-do list where each item may have a due day or a due time,
// like Apple Reminders. Four tools: list, add, update (edit / complete / reschedule), delete.
//
// In a Circle agent container the list lives on the Circle gateway: the user sees and edits it
// in the client's 日程 panel, and when a timed reminder comes due the gateway sends the agent a
// <circle-reminder> message so it can remind the user. Elsewhere (plain dsh) it is a JSON file
// (config `file`, default `$DSH_HOME/circle-reminders.json`) and nothing fires on its own.
//
// In Circle the user can turn the plugin off and set each tool to allow / ask / deny
// (Settings → 插件 → 日程); see ./permissions.js.
import { homedir } from 'node:os'
import { join } from 'node:path'
import { enforcePluginSettings, pluginSettingsFromEnv } from './permissions.js'
import { FileStore, gatewayStoreFromEnv, StoreError } from './store.js'
import { DueError, localDay, localTime, parseDue, zoneLabel } from './time.js'

export const name = 'circle-reminders'
export const inject = ['tools']

/**
 * The tools, how much they change, and the policy until the user picks one in Circle. Must match
 * the gateway's plugin catalog (circle-gateway `gateway/src/plugins.ts`). Deleting cannot be undone,
 * so it asks first; everything else runs as it did before plugins had settings.
 */
export const TOOLS = {
  reminders_list: { title: '查看日程', access: 'read', defaultPolicy: 'allow' },
  reminders_add: { title: '添加日程', access: 'write', defaultPolicy: 'allow' },
  reminders_update: { title: '修改日程', access: 'write', defaultPolicy: 'allow' },
  reminders_delete: { title: '删除日程', access: 'delete', defaultPolicy: 'ask' },
}

const TITLE_LIMIT = 500
const NOTES_LIMIT = 4000

const text = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: String(value) }],
}

const DUE = {
  type: 'string',
  description:
    'When it is due, in the user\'s local time: "YYYY-MM-DD" for a day with no time, "YYYY-MM-DDTHH:MM" for a time. ' +
    'For "in N minutes/hours" use "+Nm" / "+Nh" (exact from now). Work out dates like "tomorrow 3pm" or "Friday" from the current date yourself.',
}

export function apply(ctx, config = {}, { env = process.env, fetch: http = globalThis.fetch, now = Date.now } = {}) {
  const logger = ctx.logger?.('circle-reminders')
  const store =
    gatewayStoreFromEnv(env, http) ?? new FileStore(config?.file ?? join(env.DSH_HOME ?? join(homedir(), '.dsh'), 'circle-reminders.json'), now)
  logger?.info?.(store.fires ? 'reminders live on the Circle gateway' : `reminders live in ${store.path}`)

  const firing = store.fires
    ? 'When a reminder with a time comes due, Circle sends you a <circle-reminder> message and you remind the user; a reminder with only a day does not notify.'
    : 'Nothing notifies the user by itself here: reminders are only a list.'

  // The approval card says which reminders, by title.
  const describe = async exec => {
    const ids = Array.isArray(exec.arguments?.ids) ? exec.arguments.ids.filter(id => typeof id === 'string') : []
    if (exec.name !== 'reminders_delete' || ids.length === 0) return TOOLS[exec.name].title
    const byId = new Map((await store.list(exec.signal)).map(r => [r.id, r.title]))
    return `删除日程：${ids.map(id => `「${byId.get(id.trim()) ?? id}」`).join('、')}`
  }
  const { register } = enforcePluginSettings(ctx, { id: 'reminders', label: '日程', tools: TOOLS, settings: pluginSettingsFromEnv(env, http, now), describe })

  const run = async fn => {
    try {
      return await fn()
    } catch (error) {
      if (error instanceof StoreError || error instanceof DueError) throw new Error(error.message)
      throw error
    }
  }

  register({
    name: 'reminders_list',
    description:
      "List the user's reminders (their to-do list, shown in Circle's 日程 panel): open ones with due dates, and optionally recently completed ones. " +
      'Use it before changing reminders, to get their ids.',
    parameters: {
      type: 'object',
      properties: {
        include_completed: { type: 'boolean', description: 'Also list recently completed reminders.' },
        query: { type: 'string', description: 'Only reminders whose title or notes contain this text.' },
      },
      additionalProperties: false,
    },
    output: text,
    timeoutMs: 30_000,
    isConcurrencySafe: () => true,
    execute: (args, exec) => run(async () => formatList(await store.list(exec.signal), args ?? {}, now())),
  })

  register({
    name: 'reminders_add',
    description:
      "Add reminders to the user's list, each with an optional due day or time and notes. Use it when the user asks to be reminded or wants something on their to-do list. " +
      firing,
    parameters: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          minItems: 1,
          maxItems: 50,
          items: {
            type: 'object',
            properties: {
              title: { type: 'string', description: 'Short, in the user\'s language, e.g. "交 Data Science 作业".' },
              notes: { type: 'string', description: 'Details worth keeping (links, place, what to bring).' },
              due: DUE,
            },
            required: ['title'],
            additionalProperties: false,
          },
        },
      },
      required: ['items'],
      additionalProperties: false,
    },
    output: text,
    timeoutMs: 60_000,
    execute: (args, exec) =>
      run(async () => {
        const items = Array.isArray(args?.items) ? args.items : []
        if (items.length === 0) throw new DueError('items needs at least one reminder')
        const inputs = items.map(item => ({
          title: title(item?.title),
          ...(item?.notes !== undefined ? notes(item.notes, false) : {}),
          ...(item?.due !== undefined ? dueFields(item.due, false, now()) : {}),
        }))
        const added = []
        for (const input of inputs) added.push(await store.create(input, exec.signal))
        return `Added ${added.length === 1 ? 'a reminder' : `${added.length} reminders`}:\n${added.map(r => line(r, now())).join('\n')}`
      }),
  })

  register({
    name: 'reminders_update',
    description:
      'Change one reminder: rename it, change or clear its notes or due date/time, or mark it completed (or not). ' +
      'Mark a reminder completed only when the user says it is done. Get the id from reminders_list.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Reminder id (rem_…).' },
        title: { type: 'string' },
        notes: { type: 'string', description: 'New notes; an empty string clears them.' },
        due: { ...DUE, description: `${DUE.description} An empty string clears it.` },
        completed: { type: 'boolean' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    output: text,
    timeoutMs: 30_000,
    execute: (args, exec) =>
      run(async () => {
        const id = typeof args?.id === 'string' ? args.id.trim() : ''
        if (!id) throw new DueError('id is required')
        const patch = {
          ...(args.title !== undefined ? { title: title(args.title) } : {}),
          ...(args.notes !== undefined ? notes(args.notes, true) : {}),
          ...(args.due !== undefined ? dueFields(args.due, true, now()) : {}),
          ...(typeof args.completed === 'boolean' ? { completed: args.completed } : {}),
        }
        if (Object.keys(patch).length === 0) throw new DueError('nothing to change: give title, notes, due or completed')
        return `Updated:\n${line(await store.update(id, patch, exec.signal), now())}`
      }),
  })

  register({
    name: 'reminders_delete',
    description: 'Delete reminders for good. To finish one, mark it completed with reminders_update instead; delete only when the user asks to remove it.',
    parameters: {
      type: 'object',
      properties: {
        ids: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 50, description: 'Reminder ids (rem_…).' },
      },
      required: ['ids'],
      additionalProperties: false,
    },
    output: text,
    timeoutMs: 60_000,
    execute: (args, exec) =>
      run(async () => {
        const ids = Array.isArray(args?.ids) ? args.ids.filter(id => typeof id === 'string' && id.trim()) : []
        if (ids.length === 0) throw new DueError('ids needs at least one reminder id')
        for (const id of ids) await store.remove(id.trim(), exec.signal)
        return `Deleted ${ids.length === 1 ? '1 reminder' : `${ids.length} reminders`}.`
      }),
  })
}

function title(value) {
  if (typeof value !== 'string' || value.trim() === '') throw new DueError('every reminder needs a non-empty title')
  if (value.length > TITLE_LIMIT) throw new DueError(`a title can be up to ${TITLE_LIMIT} characters`)
  return value.trim()
}

function notes(value, clearable) {
  if (value === null && clearable) return { notes: null }
  if (typeof value !== 'string') throw new DueError('notes must be text')
  if (value.length > NOTES_LIMIT) throw new DueError(`notes can be up to ${NOTES_LIMIT} characters`)
  return value.trim() ? { notes: value.trim() } : clearable ? { notes: null } : {}
}

/** The API fields for `due`; on create, clearing means leaving them out. */
function dueFields(value, clearable, now) {
  const { dueDate, dueAt } = parseDue(value, now)
  if (clearable) return dueDate ? { dueDate } : dueAt ? { dueAt } : { dueDate: null, dueAt: null }
  return dueDate ? { dueDate } : dueAt ? { dueAt } : {}
}

/** One reminder for the model: id, title, due, notes. */
export function line(r, now) {
  const parts = [`- ${r.completed ? '[x]' : '[ ]'} ${r.id} · ${r.title}`]
  if (r.dueAt !== undefined) parts.push(`due ${localTime(r.dueAt)}${!r.completed && r.dueAt < now ? ' (past)' : ''}`)
  else if (r.dueDate !== undefined) parts.push(`due ${r.dueDate} (any time)${!r.completed && r.dueDate < localDay(now) ? ' (past)' : ''}`)
  if (r.completed && r.completedAt) parts.push(`done ${localTime(r.completedAt)}`)
  if (r.notes) parts.push(`notes: ${r.notes.replace(/\s*\n\s*/g, ' / ')}`)
  return parts.join(' · ')
}

export function formatList(reminders, { include_completed = false, query } = {}, now = Date.now()) {
  const needle = typeof query === 'string' ? query.trim().toLowerCase() : ''
  const matches = r => !needle || r.title.toLowerCase().includes(needle) || (r.notes ?? '').toLowerCase().includes(needle)
  const open = reminders.filter(r => !r.completed && matches(r))
  const done = include_completed ? reminders.filter(r => r.completed && matches(r)) : []
  const lines = [`Now: ${localTime(now)}, ${zoneLabel(now)}.`]
  if (open.length === 0 && done.length === 0) {
    lines.push(needle ? `No reminders match "${query}".` : include_completed ? 'The list is empty.' : 'No open reminders.')
    return lines.join('\n')
  }
  lines.push(`Open (${open.length}):`, ...(open.length ? open.map(r => line(r, now)) : ['(none)']))
  if (include_completed) lines.push(`Recently completed (${done.length}):`, ...(done.length ? done.map(r => line(r, now)) : ['(none)']))
  return lines.join('\n')
}
