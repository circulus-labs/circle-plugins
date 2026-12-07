// Text out of PDF attachments (bills, offer letters, timetables), with poppler's `pdftotext` like
// @circle/dsh-papers. Without poppler on the machine, PDFs are simply skipped: the mail's own text
// still goes through.
import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** Attachments bigger than this are not downloaded. */
export const PDF_LIMIT = 5 * 1024 * 1024
/** At most this many PDFs per message are read. */
export const PDFS_PER_MESSAGE = 3
/** Text kept per PDF (the first pages carry the amounts and dates). */
export const PDF_TEXT_LIMIT = 12_000

export const isPdf = attachment => /pdf/i.test(attachment?.type ?? '') || /\.pdf$/i.test(attachment?.name ?? '')

let available
/** Whether `pdftotext` can be run here (checked once). */
export async function canReadPdf() {
  available ??= new Promise(resolve => execFile('pdftotext', ['-v'], error => resolve(!error || error.code !== 'ENOENT')))
  return available
}

/** The text of a PDF's first pages, or undefined when it has none (scanned) or cannot be read. Never throws. */
export async function pdfText(bytes, { maxPages = 6, signal } = {}) {
  if (!(await canReadPdf())) return undefined
  let dir
  try {
    dir = await mkdtemp(join(tmpdir(), 'circle-mail-'))
    const file = join(dir, 'attachment.pdf')
    await writeFile(file, bytes)
    const text = await new Promise((resolve, reject) =>
      execFile(
        'pdftotext',
        ['-l', String(maxPages), '-layout', '-enc', 'UTF-8', '-eol', 'unix', file, '-'],
        { maxBuffer: 8 * 1024 * 1024, timeout: 20_000, ...(signal ? { signal } : {}) },
        (error, stdout) => (error ? reject(error) : resolve(stdout)),
      ),
    )
    const clean = String(text)
      .replace(/\f/g, '\n')
      .replace(/[ \t]+/g, ' ')
      .replace(/ *\n */g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
    return clean ? clean.slice(0, PDF_TEXT_LIMIT) : undefined
  } catch {
    return undefined
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}
