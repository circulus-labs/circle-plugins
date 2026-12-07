// Re-applies Circle's checks (packages/gmail/lib/extract.js settle) to the model answers saved in
// a circle run, after the checks changed: no new model calls. Lines without a whole raw answer
// (older runs) are left as they were and counted.
//
//   node resettle-mail.mjs --data <dir> --model gpt-6-luna [--tz Asia/Singapore]
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { settle } from '../../packages/gmail/lib/extract.js'

const { values: opts } = parseArgs({ options: { data: { type: 'string' }, model: { type: 'string', default: 'gpt-6-luna' }, tz: { type: 'string', default: 'Asia/Singapore' } } })
const mails = new Map(readFileSync(join(opts.data, 'prepared.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).map(m => [m.id, m]))
const file = join(opts.data, 'runs', opts.model, 'circle.jsonl')
let redone = 0
let kept = 0
const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => {
  const r = JSON.parse(l)
  const mail = mails.get(r.id)
  if (r.error || !mail || !Array.isArray(r.raw?.items) || r.raw.items.some(i => i && i.quote === undefined)) {
    kept += 1
    return l
  }
  const s = settle(r.raw, mail, { timeZone: opts.tz })
  redone += 1
  return JSON.stringify({ ...r, triage: s.triage, items: s.items, dropped: s.dropped })
})
writeFileSync(file, `${lines.join('\n')}\n`)
console.log(`re-settled ${redone} answers; ${kept} left as they were`)
