// Text out of PDFs, page by page, with poppler's command-line tools (`pdfinfo`, `pdftotext`).
// The plugin itself has no npm dependencies; the Circle agent image installs poppler-utils.
// How plugins get third-party code is still open (see the repo README), so this is the
// smallest choice that works, not a decision.
import { execFile } from 'node:child_process'

export class PdfError extends Error {}

/** Run a command and return its stdout; the default runner, replaceable in tests. */
export function runCommand(file, args, { signal, maxBuffer = 64 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { encoding: 'utf8', maxBuffer, signal, windowsHide: true }, (error, stdout, stderr) => {
      if (error) {
        if (error.code === 'ENOENT') reject(new PdfError(`${file} is not installed (it comes with poppler-utils)`))
        else reject(new PdfError(`${file} failed: ${(stderr || error.message).trim().split('\n')[0]}`))
        return
      }
      resolve(stdout)
    })
  })
}

/** Page count and the PDF's own title (often empty or junk), from `pdfinfo`. */
export async function pdfInfo(path, { run = runCommand, signal } = {}) {
  const out = await run('pdfinfo', ['-enc', 'UTF-8', path], { signal })
  const field = name => {
    const m = new RegExp(`^${name}:\\s*(.*)$`, 'm').exec(out)
    return m ? m[1].trim() : ''
  }
  const pages = Number.parseInt(field('Pages'), 10)
  if (!Number.isFinite(pages) || pages < 1) throw new PdfError('this file does not look like a readable PDF')
  return { pages, title: field('Title') }
}

/**
 * The text of pages `first`..`last` (1-based, inclusive), one string per page.
 * `pdftotext` ends every page with a form feed, which is how the pages are told apart.
 */
export async function pageTexts(path, first, last, { run = runCommand, signal } = {}) {
  const out = await run('pdftotext', ['-f', String(first), '-l', String(last), '-enc', 'UTF-8', '-eol', 'unix', path, '-'], { signal })
  const pages = out.split('\f')
  // The text after the last form feed is empty: drop it, then pad if a page produced nothing.
  if (pages.length > last - first + 1) pages.length = last - first + 1
  while (pages.length < last - first + 1) pages.push('')
  return pages.map(tidy)
}

/** Light clean-up that keeps paragraphs: trim lines, join hyphenated line breaks, collapse blank runs. */
export function tidy(text) {
  return text
    .split('\n')
    .map(line => line.trimEnd())
    .join('\n')
    .replace(/(\p{L})-\n(\p{Ll})/gu, '$1$2')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** "3", "3-5", "3–5", "p.3" -> { first, last }, clamped to the document. */
export function parsePages(spec, total) {
  const text = String(spec ?? '').trim().replace(/^p(p|ages?)?\.?\s*/i, '')
  const m = /^(\d+)\s*(?:[-–—~]\s*(\d+))?$/.exec(text)
  if (!m) throw new PdfError(`pages must look like "5" or "3-7", got "${spec}"`)
  const first = Number(m[1])
  const last = m[2] ? Number(m[2]) : first
  if (first < 1 || last < first) throw new PdfError(`"${spec}" is not a valid page range`)
  if (first > total) throw new PdfError(`the paper has ${total} pages; page ${first} does not exist`)
  return { first, last: Math.min(last, total) }
}

/** Is this buffer a PDF? (The header may follow a little junk, which readers accept.) */
export function looksLikePdf(bytes) {
  const head = Buffer.from(bytes.subarray(0, 1024)).toString('latin1')
  return head.includes('%PDF-')
}
