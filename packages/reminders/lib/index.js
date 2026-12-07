// Two lists for dsh, kept as one list of reminders: the user's 目标 (their own to-dos, each with
// an optional due day or time, like Apple Reminders) and the agent's 定时任务 (reminders with a
// `task`: work the agent does itself at their time, possibly repeating). Four tools: list, add,
// update (edit / complete / reschedule), delete.
//
// In a Circle agent container the lists live on the Circle gateway, and the client shows them as
// two panels, 目标 and 定时任务. When a timed to-do comes due the gateway sends the agent a
// <circle-reminder> message so it can remind the user; when a task comes due, a <circle-task>
// message, and the agent runs it in a background subagent. Elsewhere (plain dsh) it is a JSON file
// (config `file`, default `$DSH_HOME/circle-reminders.json`) and nothing fires on its own.
//
// In Circle the user can turn the plugin off and set each tool to allow / ask / deny
// (Settings → 插件 → 目标和定时任务); see ./permissions.js.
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
  reminders_list: { title: '查看目标和定时任务', access: 'read', defaultPolicy: 'allow' },
  reminders_add: { title: '添加目标或定时任务', access: 'write', defaultPolicy: 'allow' },
  reminders_update: { title: '修改目标或定时任务', access: 'write', defaultPolicy: 'allow' },
  reminders_delete: { title: '删除目标或定时任务', access: 'delete', defaultPolicy: 'ask' },
}

const TITLE_LIMIT = 500
const NOTES_LIMIT = 4000
const TASK_LIMIT = 4000
const REPEATS = ['daily', 'weekdays', 'weekly', 'monthly']

const TASK = {
  type: 'string',
  description:
    'Puts the item in your 定时任务 instead of the user\'s 目标: what you (the agent) will do when it comes due, written as a self-contained instruction ' +
    '(e.g. "Summarize today\'s AI-safety news for the user" or "Check whether the SC6117 Kaggle leaderboard changed and tell the user"). ' +
    'It needs a time ("due" with a time). Leave it out for something the user will do.',
}
const REPEAT = {
  type: 'string',
  enum: REPEATS,
  description: 'Repeat at the same local time: daily, weekdays (Mon–Fri), weekly, or monthly. Needs a time.',
}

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
    ? "Circle keeps two lists. 目标 is the user's own to-do list, things they will do: when one with a time comes due, Circle sends you a <circle-reminder> message and you remind the user (one with only a day does not notify). " +
      '定时任务 is your own list, items with a `task`, work you will do: when one comes due Circle sends you a <circle-task> message and you run it in the background with a subagent, then report. ' +
      'Add to 定时任务 when the user asks for something to be done later or regularly ("every morning, send me…", "check X on Friday"); add to 目标 when the user is the one to do it ("remind me to…"). ' +
      "When you read something with an important date in it (an email about a deadline, a bill, an exam, a booking), do not add it on your own: offer it, with one ask_user_question card (multiple choice, one option per date) when there are several, " +
      'and add only what the user picks. When an item lands on a day that already has something in 目标, say so ("same day as …" in the result).'
    : 'Nothing notifies the user by itself here: 目标 is only a list, and tasks in 定时任务 do not run by themselves.'

  // The approval card says which reminders, by title.
  const describe = async exec => {
    const ids = Array.isArray(exec.arguments?.ids) ? exec.arguments.ids.filter(id => typeof id === 'string') : []
    if (exec.name !== 'reminders_delete' || ids.length === 0) return TOOLS[exec.name].title
    const byId = new Map((await store.list(exec.signal)).map(r => [r.id, r.title]))
    return `删除：${ids.map(id => `「${byId.get(id.trim()) ?? id}」`).join('、')}`
  }
  const { register } = enforcePluginSettings(ctx, { id: 'reminders', label: '目标和定时任务', tools: TOOLS, settings: pluginSettingsFromEnv(env, http, now), describe })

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
      "List both lists: the user's 目标 (their own to-dos) and your 定时任务 (tasks you run yourself at their time), open ones with due dates, and optionally recently completed ones. " +
      'Use it before changing an item, to get its id.',
    parameters: {
      type: 'object',
      properties: {
        include_completed: { type: 'boolean', description: 'Also list recently completed reminders.' },
        query: { type: 'string', description: 'Only items whose title, notes or task contain this text.' },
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
      "Add items to the user's 目标 (their to-do list: each with an optional due day or time and notes), or, with a `task`, to your 定时任务. " +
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
              task: TASK,
              repeat: REPEAT,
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
        const inputs = items.map(item => {
          const input = {
            title: title(item?.title),
            ...(item?.notes !== undefined ? notes(item.notes, false) : {}),
            ...(item?.due !== undefined ? dueFields(item.due, false, now()) : {}),
            ...(item?.task !== undefined ? taskField(item.task, false) : {}),
            ...(item?.repeat !== undefined ? repeatField(item.repeat, false) : {}),
          }
          if ((input.task || input.repeat) && !input.dueAt) throw new DueError(`"${input.title}": a task or a repeat needs a time in "due" (e.g. "2026-12-05T09:00")`)
          return input
        })
        const added = []
        for (const input of inputs) added.push(await store.create(input, exec.signal))
        const all = await store.list(exec.signal).catch(() => added)
        const clashes = sameDay(all)
        return `Added ${added.length === 1 ? 'a reminder' : `${added.length} reminders`}:\n${added.map(r => line(r, now(), clashes.get(r.id))).join('\n')}`
      }),
  })

  register({
    name: 'reminders_update',
    description:
      'Change one item in 目标 or 定时任务: rename it, change or clear its notes, due date/time, task or repeat, or mark it completed (or not). ' +
      'Mark a to-do in 目标 completed only when the user says it is done. To stop a repeating task, set repeat to "" or mark it completed. Get the id from reminders_list.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Reminder id (rem_…).' },
        title: { type: 'string' },
        notes: { type: 'string', description: 'New notes; an empty string clears them.' },
        due: { ...DUE, description: `${DUE.description} An empty string clears it.` },
        task: { ...TASK, description: `${TASK.description} An empty string clears it (the item moves to the user's 目标).` },
        repeat: { type: 'string', enum: [...REPEATS, ''], description: `${REPEAT.description} An empty string stops repeating.` },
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
          ...(args.task !== undefined ? taskField(args.task, true) : {}),
          ...(args.repeat !== undefined ? repeatField(args.repeat, true) : {}),
          ...(typeof args.completed === 'boolean' ? { completed: args.completed } : {}),
        }
        if (Object.keys(patch).length === 0) throw new DueError('nothing to change: give title, notes, due, task, repeat or completed')
        return `Updated:\n${line(await store.update(id, patch, exec.signal), now())}`
      }),
  })

  register({
    name: 'reminders_delete',
    description: 'Delete items from 目标 or 定时任务 for good. To finish one, mark it completed with reminders_update instead; delete only when the user asks to remove it.',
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

function taskField(value, clearable) {
  if (typeof value !== 'string') throw new DueError('task must be text')
  if (value.length > TASK_LIMIT) throw new DueError(`a task can be up to ${TASK_LIMIT} characters`)
  return value.trim() ? { task: value.trim() } : clearable ? { task: null } : {}
}

function repeatField(value, clearable) {
  if (value === '' || value === null) return clearable ? { repeat: null } : {}
  if (!REPEATS.includes(value)) throw new DueError(`repeat must be one of ${REPEATS.join(', ')}`)
  return { repeat: value }
}

/** The API fields for `due`; on create, clearing means leaving them out. */
function dueFields(value, clearable, now) {
  const { dueDate, dueAt } = parseDue(value, now)
  if (clearable) return dueDate ? { dueDate } : dueAt ? { dueAt } : { dueDate: null, dueAt: null }
  return dueDate ? { dueDate } : dueAt ? { dueAt } : {}
}

/** The local day an item is due, or undefined. */
function dueDay(r) {
  return r.dueDate ?? (r.dueAt !== undefined ? localDay(r.dueAt) : undefined)
}

/**
 * Open to-dos in 目标 that share a day: id → the other titles that day. Tasks in 定时任务 are the
 * agent's own work, so they do not crowd the user's day.
 */
export function sameDay(reminders) {
  const byDay = new Map()
  for (const r of reminders) {
    const day = !r.completed && !r.task ? dueDay(r) : undefined
    if (day) byDay.set(day, [...(byDay.get(day) ?? []), r])
  }
  const out = new Map()
  for (const items of byDay.values()) {
    if (items.length < 2) continue
    for (const r of items) out.set(r.id, items.filter(o => o !== r).map(o => o.title))
  }
  return out
}

/** One reminder for the model: id, title, due, notes, and the other to-dos due the same day. */
export function line(r, now, clashes) {
  const parts = [`- ${r.completed ? '[x]' : '[ ]'} ${r.id} · ${r.title}`]
  if (r.dueAt !== undefined) parts.push(`due ${localTime(r.dueAt)}${!r.completed && r.dueAt < now ? ' (past)' : ''}`)
  else if (r.dueDate !== undefined) parts.push(`due ${r.dueDate} (any time)${!r.completed && r.dueDate < localDay(now) ? ' (past)' : ''}`)
  if (clashes?.length) parts.push(`same day as: ${clashes.map(t => `"${t}"`).join(', ')}`)
  if (r.repeat) parts.push(`repeats ${r.repeat}`)
  if (r.completed && r.completedAt) parts.push(`done ${localTime(r.completedAt)}`)
  if (r.task) parts.push(`task: ${r.task.replace(/\s*\n\s*/g, ' / ')}`)
  if (r.notes) parts.push(`notes: ${r.notes.replace(/\s*\n\s*/g, ' / ')}`)
  return parts.join(' · ')
}

/** Both lists for the model: the user's 目标, then the agent's 定时任务 (items with a task). */
export function formatList(reminders, { include_completed = false, query } = {}, now = Date.now()) {
  const needle = typeof query === 'string' ? query.trim().toLowerCase() : ''
  const matches = r => !needle || [r.title, r.notes, r.task].some(text => (text ?? '').toLowerCase().includes(needle))
  const open = reminders.filter(r => !r.completed && matches(r))
  const done = include_completed ? reminders.filter(r => r.completed && matches(r)) : []
  const lines = [`Now: ${localTime(now)}, ${zoneLabel(now)}.`]
  if (open.length === 0 && done.length === 0) {
    lines.push(needle ? `Nothing matches "${query}".` : include_completed ? 'Both lists are empty.' : 'Nothing open in 目标 or 定时任务.')
    return lines.join('\n')
  }
  const todos = open.filter(r => !r.task)
  const tasks = open.filter(r => r.task)
  const clashes = sameDay(reminders)
  const heading = "目标 — the user's own to-dos"
  lines.push(todos.length ? `${heading} (${todos.length} open):` : `${heading}: nothing open.`, ...todos.map(r => line(r, now, clashes.get(r.id))))
  lines.push(tasks.length ? `定时任务 — tasks you run yourself (${tasks.length} upcoming):` : '定时任务 — tasks you run yourself: nothing scheduled.', ...tasks.map(r => line(r, now)))
  if (include_completed) lines.push(`Recently completed (${done.length}):`, ...(done.length ? done.map(r => line(r, now)) : ['(none)']))
  return lines.join('\n')
}
