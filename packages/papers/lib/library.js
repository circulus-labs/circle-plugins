// The paper library: a folder in the agent's workspace (default `<workspace>/papers`).
//
//   library.json            index: one entry per PDF (id, title, pages, where it came from)
//   pdfs/<name>.pdf         the PDFs themselves
//   notes/<title>.md        reading notes
//   translations/<title>.md side-by-side translations, appended section by section
//   translation_style.md    the translation style guide; seeded from the plugin's copy, the user may edit it
//
// Files in the workspace are what the user can see and download, and they survive restarts.
import { createHash, randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync, appendFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export class LibraryError extends Error {}

const DEFAULT_STYLE = new URL('./translation_style.md', import.meta.url)

/** A file-name-safe slug that keeps CJK and other letters. */
export function slug(text, fallback = 'untitled') {
  return (
    String(text ?? '')
      .replace(/[^\p{L}\p{N}\-]+/gu, '-')
      .replace(/-{2,}/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 80) || fallback
  )
}

function writeAtomic(path, text) {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.${randomUUID()}.tmp`
  writeFileSync(tmp, text, 'utf8')
  renameSync(tmp, path)
}

export class Library {
  constructor(dir, now = Date.now) {
    this.dir = dir
    this.now = now
  }

  get indexPath() {
    return join(this.dir, 'library.json')
  }

  entries() {
    if (!existsSync(this.indexPath)) return []
    try {
      const data = JSON.parse(readFileSync(this.indexPath, 'utf8'))
      return Array.isArray(data?.papers) ? data.papers : []
    } catch {
      throw new LibraryError(`${this.indexPath} is not valid JSON; fix or remove it`)
    }
  }

  save(entries) {
    writeAtomic(this.indexPath, `${JSON.stringify({ papers: entries }, null, 2)}\n`)
  }

  /** Absolute path of an entry's PDF. */
  pdfPath(entry) {
    return join(this.dir, entry.file)
  }

  /**
   * Find one paper by id ("p3"), list number ("3"), or a word of its title.
   * Several title matches are an error that lists them, so the model can pick.
   */
  find(ref) {
    const entries = this.entries()
    const key = String(ref ?? '').trim()
    if (!key) throw new LibraryError('which paper? give its id (p1), number, or a word of its title')
    const byId = entries.find(e => e.id.toLowerCase() === key.toLowerCase())
    if (byId) return byId
    if (/^\d+$/.test(key) && entries[Number(key) - 1]) return entries[Number(key) - 1]
    const needle = key.toLowerCase()
    const hits = entries.filter(e => e.title.toLowerCase().includes(needle) || (e.source ?? '').toLowerCase().includes(needle))
    if (hits.length === 1) return hits[0]
    if (hits.length > 1) throw new LibraryError(`"${key}" matches ${hits.length} papers: ${hits.map(e => `${e.id} ${e.title}`).join('; ')}`)
    return undefined
  }

  /**
   * Add a PDF (its bytes) unless the same content is already there.
   * Returns { entry, added }.
   */
  add(bytes, { title, source, pages, authors, year }) {
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    const entries = this.entries()
    const twin = entries.find(e => e.sha256 === sha256)
    if (twin) return { entry: twin, added: false }
    const n = entries.reduce((max, e) => Math.max(max, Number(e.id.slice(1)) || 0), 0) + 1
    const entry = {
      id: `p${n}`,
      title: title || `Untitled paper ${n}`,
      ...(authors?.length ? { authors } : {}),
      ...(year ? { year } : {}),
      source,
      pages,
      file: `pdfs/${slug(title, `paper-${n}`)}-${sha256.slice(0, 8)}.pdf`,
      sha256,
      addedAt: new Date(this.now()).toISOString(),
    }
    mkdirSync(join(this.dir, 'pdfs'), { recursive: true })
    writeFileSync(this.pdfPath(entry), bytes)
    this.save([...entries, entry])
    return { entry, added: true }
  }

  saveNote(title, content) {
    const path = join(this.dir, 'notes', `${slug(title, 'note')}.md`)
    writeAtomic(path, `# ${title.trim()}\n\n${content.trim()}\n`)
    return path
  }

  /** Append one translated section; a new file starts with the paper's title. */
  appendTranslation(paperTitle, section, paragraphs) {
    const path = join(this.dir, 'translations', `${slug(paperTitle)}.md`)
    const parts = [`## ${section.trim()}\n`]
    for (const p of paragraphs) {
      const quoted = p.original
        .trim()
        .split('\n')
        .map(line => (line ? `> ${line}` : '>'))
        .join('\n')
      parts.push(`${quoted}\n\n${p.translation.trim()}\n`)
    }
    let block = `${parts.join('\n')}\n---\n\n`
    mkdirSync(dirname(path), { recursive: true })
    if (!existsSync(path)) block = `# ${paperTitle.trim()}（中英对照）\n\n${block}`
    appendFileSync(path, block, 'utf8')
    return path
  }

  /** Notes and translations: [{ kind, name, title }] */
  documents() {
    const out = []
    for (const kind of ['notes', 'translations']) {
      const dir = join(this.dir, kind)
      if (!existsSync(dir)) continue
      for (const name of readdirSync(dir).filter(n => n.endsWith('.md')).sort()) {
        const first = readFileSync(join(dir, name), 'utf8').split('\n', 1)[0].replace(/^#\s*/, '')
        out.push({ kind, name, title: first })
      }
    }
    return out
  }

  /** The translation style guide: the user's copy in the library, seeded from the plugin's default. */
  translationStyle() {
    const path = join(this.dir, 'translation_style.md')
    if (!existsSync(path) && existsSync(DEFAULT_STYLE)) {
      mkdirSync(this.dir, { recursive: true })
      copyFileSync(DEFAULT_STYLE, path)
    }
    return existsSync(path) ? { path, text: readFileSync(path, 'utf8').trim() } : { path, text: '' }
  }
}
