// Turns the raw Gmail payloads saved by `circle-eval fetch` into what Circle's Gmail plugin sees:
// the same MIME parsing (parseMessage) and the same PDF reading (pdfText) as the product.
//
//   node prepare-mail.mjs <private dir>
// writes <private dir>/prepared.jsonl, one message per line.
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseMessage } from '../../packages/gmail/lib/gmail.js'
import { pdfText } from '../../packages/gmail/lib/attachments.js'

const dir = process.argv[2]
if (!dir) {
  console.error('usage: node prepare-mail.mjs <private dir>')
  process.exit(2)
}
const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'))
const out = []
let pdfs = 0
let pdfsRead = 0
for (const entry of manifest.messages) {
  const saved = JSON.parse(readFileSync(join(dir, 'mail', `${entry.id}.json`), 'utf8'))
  const m = parseMessage(saved.raw)
  const attachments = []
  for (const pdf of saved.pdfs ?? []) {
    pdfs += 1
    const text = await pdfText(readFileSync(join(dir, 'mail', pdf.file)))
    if (text) pdfsRead += 1
    attachments.push({ name: pdf.name, ...(text ? { text } : {}) })
  }
  out.push({
    id: m.id,
    stratum: entry.stratum,
    split: entry.split,
    from: m.from,
    to: m.to,
    cc: m.cc,
    date: m.date,
    receivedAt: m.receivedAt,
    subject: m.subject,
    snippet: m.snippet,
    labels: m.labels,
    body: m.body,
    attachmentNames: m.attachments.map(a => a.name),
    attachments,
  })
}
writeFileSync(join(dir, 'prepared.jsonl'), out.map(m => JSON.stringify(m)).join('\n') + '\n')
console.log(`prepared ${out.length} messages (${pdfsRead}/${pdfs} PDFs had text)`)
