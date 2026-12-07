// Gmail REST calls and the MIME work around them. Plain functions over an access token, so they
// can be tested with a fake fetch.

const API = 'https://gmail.googleapis.com/gmail/v1/users/me'
const MAX_BODY_CHARS = 30_000

export class GmailError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

async function call(http, token, path, { method = 'GET', body, signal } = {}) {
  const res = await http(`${API}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal,
  })
  const json = await res.json().catch(() => ({}))
  if (!res.ok) throw new GmailError(res.status, `Gmail API ${method} ${path.split('?')[0]}: ${json.error?.message ?? `HTTP ${res.status}`}`)
  return json
}

const header = (headers, name) => headers?.find(h => h.name.toLowerCase() === name.toLowerCase())?.value ?? ''

/** Just the ids of the messages matching a query, newest first: one cheap call, for the watch. */
export async function listIds(http, token, query, max, signal) {
  return (await list(http, token, query, max, signal)).ids
}

async function list(http, token, query, max, signal) {
  const params = new URLSearchParams({ q: query, maxResults: String(max) })
  const res = await call(http, token, `/messages?${params}`, { signal })
  const ids = (res.messages ?? []).map(m => m.id)
  return { ids, estimate: res.resultSizeEstimate ?? ids.length }
}

/** Messages matching a Gmail search query, newest first, with their headline fields. */
export async function search(http, token, query, max, signal) {
  const { ids, estimate } = await list(http, token, query, max, signal)
  const messages = await headlinesOf(http, token, ids, signal)
  return { estimate: Math.max(estimate, messages.length), messages }
}

/** The headline fields (sender, subject, date, snippet) of these messages, in the same order. */
export async function headlinesOf(http, token, ids, signal) {
  const meta = new URLSearchParams([['format', 'metadata'], ...['From', 'To', 'Subject', 'Date'].map(h => ['metadataHeaders', h])])
  const messages = await Promise.all(ids.map(id => call(http, token, `/messages/${encodeURIComponent(id)}?${meta}`, { signal })))
  return messages.map(m => ({
      id: m.id,
      threadId: m.threadId,
      from: header(m.payload?.headers, 'From'),
      to: header(m.payload?.headers, 'To'),
      subject: header(m.payload?.headers, 'Subject'),
      date: header(m.payload?.headers, 'Date'),
      snippet: decodeEntities(m.snippet ?? ''),
      unread: (m.labelIds ?? []).includes('UNREAD'),
      internalDate: Number(m.internalDate) || undefined,
    }))
}

/** One message with its readable text and attachment names. */
export async function read(http, token, id, signal) {
  return parseMessage(await call(http, token, `/messages/${encodeURIComponent(id)}?format=full`, { signal }), MAX_BODY_CHARS)
}

/** Every message in the thread `id` belongs to, oldest first; bodies share the length budget. */
export async function readThread(http, token, id, signal) {
  const m = await call(http, token, `/messages/${encodeURIComponent(id)}?format=minimal`, { signal })
  const thread = await call(http, token, `/threads/${encodeURIComponent(m.threadId)}?format=full`, { signal })
  const messages = thread.messages ?? []
  const each = Math.max(2_000, Math.floor(MAX_BODY_CHARS / Math.max(messages.length, 1)))
  return { threadId: m.threadId, messages: messages.map(message => parseMessage(message, each)) }
}

/** Downloads one attachment's bytes (`attachmentId` from a read message's `attachments`). */
export async function attachmentBytes(http, token, messageId, attachmentId, signal) {
  const res = await call(http, token, `/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}`, { signal })
  return Buffer.from(res.data ?? '', 'base64url')
}

/** A Gmail `format=full` message as readable text, headers and attachment list (exported for the evaluation harness). */
export function parseMessage(m, maxChars = MAX_BODY_CHARS) {
  const headers = m.payload?.headers ?? []
  const plain = []
  const html = []
  const attachments = []
  walk(m.payload, part => {
    const type = (part.mimeType ?? '').toLowerCase()
    if (part.filename) {
      attachments.push({ name: part.filename, type, size: part.body?.size ?? 0, ...(part.body?.attachmentId ? { attachmentId: part.body.attachmentId } : {}) })
    } else if (part.body?.data && type === 'text/plain') {
      plain.push(decodePart(part))
    } else if (part.body?.data && type === 'text/html') {
      html.push(htmlToText(decodePart(part)))
    }
  })
  let body = (plain.length ? plain : html).join('\n\n').replace(/\r\n/g, '\n').trim()
  const truncated = body.length > maxChars
  if (truncated) body = body.slice(0, maxChars)
  return {
    id: m.id,
    threadId: m.threadId,
    from: header(headers, 'From'),
    to: header(headers, 'To'),
    cc: header(headers, 'Cc'),
    date: header(headers, 'Date'),
    subject: header(headers, 'Subject'),
    labels: m.labelIds ?? [],
    snippet: decodeEntities(m.snippet ?? ''),
    ...(Number(m.internalDate) ? { receivedAt: Number(m.internalDate) } : {}),
    body,
    truncated,
    attachments,
  }
}

/**
 * Sends a plain-text message. With `replyTo` (a message id) it threads the reply: same thread,
 * In-Reply-To/References, and "Re: <subject>" unless a subject is given.
 */
export async function send(http, token, draft, signal) {
  const { raw, threadId } = await compose(http, token, draft, signal)
  const sent = await call(http, token, '/messages/send', { method: 'POST', body: { raw, ...(threadId ? { threadId } : {}) }, signal })
  return { id: sent.id, threadId: sent.threadId }
}

/** Saves a draft (threaded like `send` when replying). */
export async function saveDraft(http, token, draft, signal) {
  const { raw, threadId } = await compose(http, token, draft, signal)
  const saved = await call(http, token, '/drafts', { method: 'POST', body: { message: { raw, ...(threadId ? { threadId } : {}) } }, signal })
  return { id: saved.id, messageId: saved.message?.id, threadId: saved.message?.threadId }
}

async function compose(http, token, draft, signal) {
  let threadId
  const extra = []
  let subject = draft.subject
  if (draft.replyTo) {
    const meta = new URLSearchParams([['format', 'metadata'], ...['Subject', 'Message-ID', 'References'].map(h => ['metadataHeaders', h])])
    const original = await call(http, token, `/messages/${encodeURIComponent(draft.replyTo)}?${meta}`, { signal })
    threadId = original.threadId
    const messageId = header(original.payload?.headers, 'Message-ID')
    if (messageId) {
      extra.push(['In-Reply-To', messageId])
      extra.push(['References', `${header(original.payload?.headers, 'References')} ${messageId}`.trim()])
    }
    if (!subject) {
      const base = header(original.payload?.headers, 'Subject')
      subject = /^re:/i.test(base) ? base : `Re: ${base}`
    }
  }
  return { raw: buildMessage({ ...draft, subject: subject ?? '', extra }), threadId }
}

/** Headline fields (subject, from) for a few messages, e.g. to show what an action touches. */
export async function headlines(http, token, ids, signal) {
  const meta = new URLSearchParams([['format', 'metadata'], ...['From', 'Subject'].map(h => ['metadataHeaders', h])])
  return Promise.all(
    ids.map(async id => {
      const m = await call(http, token, `/messages/${encodeURIComponent(id)}?${meta}`, { signal })
      return { id, subject: header(m.payload?.headers, 'Subject'), from: header(m.payload?.headers, 'From') }
    }),
  )
}

/** The user's labels: system ones (INBOX, UNREAD, STARRED…) and their own. */
export async function labels(http, token, signal) {
  return (await call(http, token, '/labels', { signal })).labels ?? []
}

/** Adds and removes label ids on up to 1000 messages at once. */
export async function modifyLabels(http, token, ids, add, remove, signal) {
  await call(http, token, '/messages/batchModify', {
    method: 'POST',
    body: { ids, ...(add.length ? { addLabelIds: add } : {}), ...(remove.length ? { removeLabelIds: remove } : {}) },
    signal,
  })
}

/** Moves messages to the trash (Gmail empties it after 30 days). */
export async function trash(http, token, ids, signal) {
  await Promise.all(ids.map(id => call(http, token, `/messages/${encodeURIComponent(id)}/trash`, { method: 'POST', signal })))
}

/** RFC 5322 message, base64url-encoded as the Gmail API wants it. Gmail fills in From. */
export function buildMessage({ to, cc = [], bcc = [], subject, body, extra = [] }) {
  const lines = []
  const add = (name, value) => {
    if (/[\r\n]/.test(value)) throw new Error(`${name} must be a single line`)
    lines.push(`${name}: ${value}`)
  }
  if (to.length) add('To', to.join(', '))
  if (cc.length) add('Cc', cc.join(', '))
  if (bcc.length) add('Bcc', bcc.join(', '))
  add('Subject', encodeWord(subject))
  for (const [name, value] of extra) add(name, value)
  add('MIME-Version', '1.0')
  add('Content-Type', 'text/plain; charset="UTF-8"')
  add('Content-Transfer-Encoding', 'base64')
  const encoded = Buffer.from(body.replace(/\r?\n/g, '\r\n'), 'utf8').toString('base64').replace(/.{76}/g, '$&\r\n')
  return Buffer.from(`${lines.join('\r\n')}\r\n\r\n${encoded}`, 'utf8').toString('base64url')
}

/** RFC 2047 encoded-word for non-ASCII header text. */
function encodeWord(text) {
  // eslint-disable-next-line no-control-regex
  return /^[\x20-\x7e]*$/.test(text) ? text : `=?UTF-8?B?${Buffer.from(text, 'utf8').toString('base64')}?=`
}

const ADDRESS = /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/
/** Accepts "a@b.com" or "Name <a@b.com>"; returns undefined when it is not an address. */
export function normalizeAddress(value) {
  const text = String(value).trim()
  const angle = /^(.*)<([^<>]+)>$/.exec(text)
  const address = (angle ? angle[2] : text).trim()
  if (!ADDRESS.test(address)) return undefined
  const name = angle?.[1].trim().replace(/^"|"$/g, '')
  return name ? `${encodeWord(name)} <${address}>` : address
}

function walk(part, visit) {
  if (!part) return
  visit(part)
  for (const child of part.parts ?? []) walk(child, visit)
}

function decodePart(part) {
  const bytes = Buffer.from(part.body.data, 'base64url')
  const charset = /charset="?([^";]+)"?/i.exec(header(part.headers, 'Content-Type'))?.[1]?.toLowerCase() ?? 'utf-8'
  try {
    return new TextDecoder(charset).decode(bytes)
  } catch {
    return new TextDecoder('utf-8').decode(bytes)
  }
}

/** Good-enough HTML to text for reading mail: drops markup, keeps line structure. */
export function htmlToText(html) {
  return decodeEntities(
    html
      .replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, '')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|tr|li|h[1-6]|table|blockquote)>/gi, '\n')
      .replace(/<li[^>]*>/gi, '• ')
      .replace(/<a\s[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (_, href, text) => (text.trim() && !href.startsWith('mailto:') ? `${text} (${href})` : text))
      .replace(/<[^>]+>/g, ''),
  )
    .replace(/[ \t ]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function decodeEntities(text) {
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" }
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+|#39);/gi, (all, code) => {
    if (code[0] === '#') {
      const n = code[1] === 'x' || code[1] === 'X' ? parseInt(code.slice(2), 16) : Number(code.slice(1))
      return Number.isFinite(n) ? String.fromCodePoint(n) : all
    }
    return named[code.toLowerCase()] ?? all
  })
}
