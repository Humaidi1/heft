// Weighs a PDF by walking its raw bytes. Libraries hand back the finished
// document, which hides exactly what we're after: where the bytes went,
// including the ones no reader will ever show.

import { inflateSync, unzlibSync } from 'fflate'
import { hash } from './hash.js'

const latin1 = new TextDecoder('latin1')

// --- values ---------------------------------------------------------------
// Names become '/Name', references become { ref }, dictionaries become Maps.

const SPACE = /[\x00\t\n\f\r ]*(?:%[^\r\n]*[\x00\t\n\f\r ]*)*/y
const ATOM = /[^\x00\t\n\f\r ()<>[\]{}/%]+/y
const REF = /(\d+)[\x00\t\n\f\r ]+(\d+)[\x00\t\n\f\r ]+R(?![A-Za-z])/y

class Parser {
  constructor(text, pos = 0) {
    this.text = text
    this.pos = pos
  }

  match(re) {
    re.lastIndex = this.pos
    const m = re.exec(this.text)
    if (m) this.pos = re.lastIndex
    return m
  }

  value(depth = 0) {
    this.match(SPACE)
    const { text, pos } = this
    const c = text[pos]
    if (c === undefined || depth > 200) return undefined
    if (c === '<' && text[pos + 1] === '<') {
      this.pos += 2
      const dict = new Map()
      for (;;) {
        this.match(SPACE)
        if (this.text.startsWith('>>', this.pos)) { this.pos += 2; return dict }
        const key = this.value(depth + 1)
        if (typeof key !== 'string' || key[0] !== '/') return dict
        dict.set(key.slice(1), this.value(depth + 1))
      }
    }
    if (c === '[') {
      this.pos++
      const list = []
      for (;;) {
        this.match(SPACE)
        if (this.text[this.pos] === ']') { this.pos++; return list }
        const before = this.pos
        const v = this.value(depth + 1)
        if (v === undefined || this.pos === before) return list
        list.push(v)
      }
    }
    if (c === '/') {
      this.pos++
      return '/' + (this.match(ATOM)?.[0] ?? '').replace(/#([\da-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
    }
    if (c === '(') return this.string()
    if (c === '<') {
      const end = text.indexOf('>', pos)
      this.pos = end < 0 ? text.length : end + 1
      return { string: text.slice(pos + 1, this.pos - 1) }
    }
    const ref = this.match(REF)
    if (ref) return { ref: +ref[1] }
    const atom = this.match(ATOM)?.[0]
    if (atom === undefined) { this.pos++; return null }
    if (atom === 'true' || atom === 'false') return atom === 'true'
    return Number.isNaN(+atom) ? { op: atom } : +atom
  }

  string() {
    const start = ++this.pos
    for (let depth = 1; this.pos < this.text.length; this.pos++) {
      const c = this.text[this.pos]
      if (c === '\\') this.pos++
      else if (c === '(') depth++
      else if (c === ')' && --depth === 0) break
    }
    return { string: this.text.slice(start, this.pos++) }
  }
}

// --- streams --------------------------------------------------------------

function inflate(bytes) {
  try { return unzlibSync(bytes) } catch { /* fall through */ }
  try { return inflateSync(bytes.subarray(2)) } catch { return null }
}

function ascii85(bytes) {
  const out = []
  let group = []
  const flush = () => {
    const n = group.length
    if (n < 2) return
    while (group.length < 5) group.push(84)
    const v = group.reduce((a, c) => a * 85 + c, 0)
    out.push(...[v / 2 ** 24, v / 65536, v / 256, v].slice(0, n - 1).map(x => Math.floor(x) & 255))
    group = []
  }
  for (const c of bytes) {
    if (c === 126) break                              // ~> ends the data
    if (c === 122 && !group.length) out.push(0, 0, 0, 0)
    else if (c >= 33 && c <= 117 && group.push(c - 33) === 5) flush()
  }
  flush()
  return Uint8Array.from(out)
}

export function undoPredictor(data, columns, colors = 1, bits = 8) {
  const bpp = Math.max(1, (colors * bits) >> 3)
  const row = Math.ceil((columns * colors * bits) / 8)
  const rows = Math.floor(data.length / (row + 1))
  const out = new Uint8Array(rows * row)
  for (let y = 0; y < rows; y++) {
    const type = data[y * (row + 1)]
    for (let x = 0; x < row; x++) {
      const raw = data[y * (row + 1) + 1 + x]
      const left = x >= bpp ? out[y * row + x - bpp] : 0
      const up = y ? out[(y - 1) * row + x] : 0
      const corner = y && x >= bpp ? out[(y - 1) * row + x - bpp] : 0
      let guess = 0
      if (type === 1) guess = left
      else if (type === 2) guess = up
      else if (type === 3) guess = (left + up) >> 1
      else if (type === 4) {
        const p = left + up - corner
        const a = Math.abs(p - left), b = Math.abs(p - up), c = Math.abs(p - corner)
        guess = a <= b && a <= c ? left : b <= c ? up : corner
      }
      out[y * row + x] = raw + guess
    }
  }
  return out
}

// --- the file -------------------------------------------------------------

export class Pdf {
  constructor(bytes) {
    this.bytes = bytes
    this.text = latin1.decode(bytes)
    this.objects = new Map()    // number -> the version readers use
    this.replaced = []          // earlier versions of the same objects
    this.packed = new Map()     // objects that live inside an object stream
    this.scan()
    this.findTrailer()
    this.unpack()
  }

  scan() {
    const { text } = this
    const OBJ = /(\d+)[\x00\t\n\f\r ]+(\d+)[\x00\t\n\f\r ]+obj(?![a-z])/g
    for (let m; (m = OBJ.exec(text));) {
      const parser = new Parser(text, OBJ.lastIndex)
      const obj = { num: +m[1], start: m.index, value: parser.value() }
      let end = parser.pos
      parser.match(SPACE)
      if (obj.value instanceof Map && text.startsWith('stream', parser.pos)) {
        let at = parser.pos + 6
        if (text[at] === '\r') at++
        if (text[at] === '\n') at++
        obj.at = at
        obj.length = this.streamLength(obj.value.get('Length'), at)
        end = text.indexOf('endstream', at + obj.length) + 9
        if (end < 9) end = text.length
      }
      const close = text.indexOf('endobj', end)
      const next = text.slice(end, end + 40).search(/\d+\s+\d+\s+obj/)
      obj.end = close < 0 || (next >= 0 && close > end + next) ? end : close + 6
      OBJ.lastIndex = obj.end
      const old = this.objects.get(obj.num)
      if (old) this.replaced.push(old)
      this.objects.set(obj.num, obj)
    }
  }

  streamLength(length, at) {
    const { text } = this
    if (length?.ref) {
      const m = new RegExp(`(?:^|[\\r\\n ])${length.ref}[ \\r\\n]+\\d+[ \\r\\n]+obj[ \\r\\n]+(\\d+)`).exec(text.slice(at))
      length = this.objects.get(length.ref)?.value ?? (m && +m[1])
    }
    if (typeof length === 'number' && /^\s*endstream/.test(text.slice(at + length, at + length + 14))) return length
    // a wrong /Length is common, so trust the closing keyword instead
    let end = text.indexOf('endstream', at)
    if (end < 0) end = text.length
    if (text[end - 1] === '\n') end--
    if (text[end - 1] === '\r') end--
    return end - at
  }

  findTrailer() {
    this.trailer = new Map()
    const add = dict => { for (const [k, v] of dict) this.trailer.set(k, v) }
    for (const m of this.text.matchAll(/trailer\s*(?=<<)/g)) {
      const dict = new Parser(this.text, m.index + 7).value()
      if (dict instanceof Map) add(dict)
    }
    const tables = [...this.objects.values()].filter(o => this.is(o.value, 'Type', '/XRef')).sort((a, b) => a.start - b.start)
    // a linearized file keeps its first section last, but both name the same Root
    for (const t of tables) add(t.value)
  }

  is = (dict, key, name) => dict instanceof Map && dict.get(key) === name

  unpack() {
    if (this.trailer.has('Encrypt')) return
    for (const holder of [...this.objects.values()].sort((a, b) => a.start - b.start)) {
      if (!this.is(holder.value, 'Type', '/ObjStm')) continue
      const data = this.decode(holder)
      if (!data) continue
      const text = latin1.decode(data)
      const first = this.get(holder.value.get('First'))
      const index = text.slice(0, first).trim().split(/\s+/).map(Number)
      for (let i = 0; i + 1 < index.length; i += 2) {
        const loose = this.objects.get(index[i])
        if (loose && loose.start > holder.start) continue   // rewritten later in the file
        this.packed.set(index[i], { num: index[i], holder, value: new Parser(text, first + index[i + 1]).value() })
      }
    }
  }

  raw(obj) {
    return this.bytes.subarray(obj.at, obj.at + obj.length)
  }

  decode(obj) {
    let data = this.raw(obj)
    const filters = [this.get(obj.value.get('Filter')) ?? []].flat().map(f => this.get(f))
    const parms = [this.get(obj.value.get('DecodeParms')) ?? []].flat().map(p => this.get(p))
    for (const [i, filter] of filters.entries()) {
      if (filter === '/ASCII85Decode' || filter === '/A85') { data = ascii85(data); continue }
      if (filter !== '/FlateDecode' && filter !== '/Fl') return null
      data = inflate(data)
      if (!data) return null
      const p = parms[i]
      if (p instanceof Map && (this.get(p.get('Predictor')) || 1) >= 10) {
        data = undoPredictor(data, this.get(p.get('Columns')) || 1, this.get(p.get('Colors')) || 1, this.get(p.get('BitsPerComponent')) || 8)
      }
    }
    return data
  }

  lookup(num) {
    return this.packed.get(num) || this.objects.get(num)
  }

  get(v) {
    for (let i = 0; v?.ref && i < 20; i++) v = this.lookup(v.ref)?.value
    return v
  }

  pages() {
    const out = []
    const seen = new Set()
    const visit = (ref, inherited) => {
      if (!ref?.ref || seen.has(ref.ref)) return
      seen.add(ref.ref)
      const node = this.get(ref)
      if (!(node instanceof Map)) return
      const resources = node.get('Resources') ?? inherited
      const kids = this.get(node.get('Kids'))
      if (Array.isArray(kids)) kids.forEach(k => visit(k, resources))
      else out.push({ num: ref.ref, dict: node, resources })
    }
    visit(this.get(this.trailer.get('Root'))?.get?.('Pages'))
    return out
  }
}

// --- where pictures land on the page --------------------------------------

const multiply = (m, n) => [
  m[0] * n[0] + m[1] * n[2], m[0] * n[1] + m[1] * n[3],
  m[2] * n[0] + m[3] * n[2], m[2] * n[1] + m[3] * n[3],
  m[4] * n[0] + m[5] * n[2] + n[4], m[4] * n[1] + m[5] * n[3] + n[5],
]

function drawings(pdf, data, resources, matrix, found, depth = 0) {
  const parser = new Parser(latin1.decode(data))
  const xobjects = pdf.get(pdf.get(resources)?.get?.('XObject'))
  let stack = [], args = []
  for (;;) {
    const before = parser.pos
    const v = parser.value()
    if (v === undefined || parser.pos === before) return
    if (!v?.op) { args.push(v); continue }
    if (v.op === 'q') stack.push(matrix)
    else if (v.op === 'Q') matrix = stack.pop() || matrix
    else if (v.op === 'cm' && args.length >= 6) matrix = multiply(args.slice(-6), matrix)
    else if (v.op === 'ID') {
      // inline image: skip its bytes, or they'd be read as operators
      const end = /[\s]EI(?=[\s]|$)/g
      end.lastIndex = parser.pos
      if (!end.exec(parser.text)) return
      parser.pos = end.lastIndex
    } else if (v.op === 'Do') {
      const ref = xobjects?.get?.(String(args.at(-1)).slice(1))
      const obj = ref?.ref && pdf.lookup(ref.ref)
      if (obj && pdf.is(obj.value, 'Subtype', '/Image')) {
        found(ref.ref, Math.hypot(matrix[0], matrix[1]) / 72, Math.hypot(matrix[2], matrix[3]) / 72)
      } else if (obj && pdf.is(obj.value, 'Subtype', '/Form') && depth < 8) {
        const inner = obj.at !== undefined && pdf.decode(obj)
        const m = pdf.get(obj.value.get('Matrix'))
        if (inner) drawings(pdf, inner, obj.value.get('Resources') ?? resources, Array.isArray(m) ? multiply(m, matrix) : matrix, found, depth + 1)
      }
    }
    args = []
  }
}

// --- the weighing ---------------------------------------------------------

export function readPdf(bytes) {
  const pdf = new Pdf(bytes)
  if (!pdf.objects.size) return null
  const locked = pdf.trailer.has('Encrypt')
  const owner = new Map()     // object number -> { kind, name, ... }
  const claim = (ref, tag) => { if (ref?.ref && !owner.has(ref.ref)) owner.set(ref.ref, tag) }

  // Reachability. Anything the trailer can't lead to is left over from an edit.
  const live = new Set()
  const queue = [pdf.trailer.get('Root'), pdf.trailer.get('Info'), pdf.trailer.get('Encrypt')]
  const chase = v => {
    if (v?.ref) queue.push(v)
    else if (v instanceof Map) for (const x of v.values()) chase(x)
    else if (Array.isArray(v)) v.forEach(chase)
  }
  while (queue.length) {
    const v = queue.pop()
    if (!v?.ref) { chase(v); continue }
    if (live.has(v.ref)) continue
    live.add(v.ref)
    chase(pdf.lookup(v.ref)?.value)
  }

  const images = new Map()
  const pages = pdf.pages()
  const pageOfFont = new Map()
  pages.forEach((page, i) => {
    const contents = pdf.get(page.dict.get('Contents'))
    const parts = Array.isArray(contents) ? contents : [page.dict.get('Contents')]
    const chunks = []
    for (const ref of parts) {
      claim(ref, { kind: 'text', name: 'Page text and drawing', page: i + 1 })
      const obj = ref?.ref && pdf.lookup(ref.ref)
      const data = !locked && obj?.at !== undefined && pdf.decode(obj)
      if (data) chunks.push(data)
    }
    const joined = new Uint8Array(chunks.reduce((n, c) => n + c.length + 1, 0)).fill(10)
    chunks.reduce((at, c) => (joined.set(c, at), at + c.length + 1), 0)
    const scale = pdf.get(page.dict.get('UserUnit')) || 1
    drawings(pdf, joined, page.resources, [scale, 0, 0, scale, 0, 0], (num, w, h) => {
      const at = images.get(num) || images.set(num, { pages: new Set(), w: 0, h: 0 }).get(num)
      at.pages.add(i + 1)
      at.w = Math.max(at.w, w)
      at.h = Math.max(at.h, h)
    })
    const fonts = pdf.get(pdf.get(page.resources)?.get?.('Font'))
    if (fonts instanceof Map) for (const f of fonts.values()) {
      const dict = pdf.get(f)
      const descendant = pdf.get(pdf.get(dict?.get?.('DescendantFonts'))?.[0])
      const descriptor = (descendant ?? dict)?.get?.('FontDescriptor')
      if (descriptor?.ref) (pageOfFont.get(descriptor.ref) || pageOfFont.set(descriptor.ref, new Set()).get(descriptor.ref)).add(i + 1)
    }
  })

  const everything = new Map([...pdf.objects, ...pdf.packed])
  for (const [num, { value: d }] of everything) {
    if (!(d instanceof Map)) continue
    for (const key of ['FontFile', 'FontFile2', 'FontFile3']) {
      if (!d.get(key)) continue
      const full = String(pdf.get(d.get('FontName')) || '/Font').slice(1)
      const subset = /^[A-Z]{6}\+/.test(full)
      claim(d.get(key), { kind: 'font', name: full.replace(/^[A-Z]{6}\+/, ''), subset, where: [...(pageOfFont.get(num) || [])] })
    }
    claim(d.get('ToUnicode'), { kind: 'font', name: 'Character maps', group: 'cmaps' })
    if (pdf.is(d, 'Subtype', '/Image')) {
      const mask = d.get('SMask') ?? d.get('Mask')
      if (mask?.ref) claim(mask, { kind: 'image', mask: num })
    }
    const embedded = pdf.get(d.get('EF'))
    if (embedded instanceof Map) {
      const name = pdf.get(d.get('UF')) ?? pdf.get(d.get('F'))
      for (const ref of embedded.values()) claim(ref, { kind: 'embedded', name: readable(name?.string) || 'Attached file' })
    }
    claim(d.get('JS'), { kind: 'text', name: 'JavaScript' })
  }

  const items = new Map()
  const add = (id, init, size) => {
    const item = items.get(id) || items.set(id, { id, bytes: 0, count: 0, ...init }).get(id)
    item.bytes += size
    item.count++
    return item
  }

  // a linearized file has a stream of hints that only its header mentions, by offset
  const hints = [...pdf.objects.values()].find(o => linearization(o.value))?.value.get('H')?.[0]
  const masks = []
  for (const obj of pdf.objects.values()) {
    const size = obj.end - obj.start
    const d = obj.value
    const holdsLive = pdf.is(d, 'Type', '/ObjStm') || pdf.is(d, 'Type', '/XRef')
    if (!live.has(obj.num) && !holdsLive && !linearization(d) && obj.start !== hints) {
      add('unused', { kind: 'old', name: 'Objects nothing points to' }, size)
      continue
    }
    const tag = owner.get(obj.num)
    if (tag?.mask) { masks.push([tag.mask, size]); continue }
    if (pdf.is(d, 'Subtype', '/Image')) {
      const drawn = images.get(obj.num)
      const w = pdf.get(d.get('Width')), h = pdf.get(d.get('Height'))
      const filters = [pdf.get(d.get('Filter')) ?? []].flat().map(f => pdf.get(f))
      const filter = filters.at(-1)
      const data = pdf.raw(obj)
      const item = add(obj.num, {
        kind: 'image', name: 'Image', object: obj.num, hash: hash(data),
        where: drawn ? [...drawn.pages].map(p => `Page ${p}`) : [],
        uses: drawn ? [{ inches: { w: drawn.w, h: drawn.h }, cropped: 0 }] : [],
      }, size)
      if (w && h) item.pixels = { w, h }
      if (filter === '/DCTDecode' && filters.length === 1 && !locked) Object.assign(item, { data, type: 'image/jpeg' })
      else item.encoding = String(filter || 'raw').replace('/', '')
      continue
    }
    if (tag?.kind === 'text' && tag.page) {
      if (size > bytes.length * 0.02) add(`page${tag.page}`, { kind: 'text', name: `Text and drawing on page ${tag.page}`, where: [`Page ${tag.page}`] }, size)
      else add('pages', { kind: 'text', name: 'Page text and drawing' }, size)
      continue
    }
    if (tag) {
      const item = add(tag.group || obj.num, { kind: tag.kind, name: tag.name }, size)
      if (tag.where) item.where = tag.where.map(p => `Page ${p}`)
      if (tag.subset !== undefined) item.subset = tag.subset
      continue
    }
    if (d instanceof Map && (d.has('S') || d.get('Type') === '/StructElem') && d.has('P') && obj.at === undefined) add('tags', { kind: 'text', name: 'Accessibility tags' }, size)
    else if (pdf.is(d, 'Type', '/Metadata')) add('xmp', { kind: 'text', name: 'Metadata' }, size)
    else if (pdf.is(d, 'Subtype', '/Form')) add('forms', { kind: 'text', name: 'Reusable drawings' }, size)
    else if (d instanceof Map && obj.at !== undefined && d.has('N') && !holdsLive) add('icc', { kind: 'text', name: 'Color profiles' }, size)
    else add('structure', { kind: 'overhead', name: 'Document structure' }, size)
  }
  for (const [parent, size] of masks) {
    const item = items.get(parent)
    if (item) { item.bytes += size; item.maskBytes = (item.maskBytes || 0) + size }
    else add('unused', { kind: 'old', name: 'Objects nothing points to' }, size)
  }
  for (const obj of pdf.replaced) {
    add('replaced', { kind: 'old', name: 'Earlier versions of this file' }, obj.end - obj.start)
  }

  const list = [...items.values()]
  const counted = list.reduce((sum, i) => sum + i.bytes, 0)
  list.push({ id: 'xref', kind: 'overhead', name: 'Index and padding', bytes: bytes.length - counted })
  return {
    format: 'pdf', total: bytes.length, items: list, pages: pages.length, locked, pdf,
    signed: /\/ByteRange\s*\[/.test(pdf.text),
  }
}

const linearization = d => d instanceof Map && d.has('Linearized')

function readable(s) {
  if (!s) return ''
  if (!s.startsWith('þÿ')) return s.replace(/\\(.)/g, '$1')
  let out = ''
  for (let i = 2; i + 1 < s.length; i += 2) out += String.fromCharCode(s.charCodeAt(i) * 256 + s.charCodeAt(i + 1))
  return out
}
