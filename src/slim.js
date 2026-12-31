// Makes the smaller copy. Every step here either loses nothing, or lowers a
// picture's resolution to a level the caller picked. If a step doesn't make
// something smaller, the original stays.

import { zipSync } from 'fflate'
import { duplicates } from './findings.js'
import { openPackage, resolve } from './read/office.js'
import { orientation, sniff } from './read/image.js'

const QUALITY = 0.85

export function refusal(report) {
  if (report.locked) return 'This PDF is encrypted, so Heft can weigh it but not rewrite it.'
  if (report.signed) return 'This file is digitally signed. Any change, even a harmless one, would break the signature.'
  return null
}

export function slim(bytes, report, options) {
  const no = refusal(report)
  if (no) throw new Error(no)
  return report.format === 'pdf' ? slimPdf(bytes, report, options) : slimOffice(bytes, report, options)
}

/** Pixel size to aim for, or null to leave the dimensions alone. */
export function target(item, limit) {
  if (!limit || !item.pixels || !item.uses?.length || item.uses.some(u => !u.inches)) return null
  const scale = Math.max(...item.uses.map(u =>
    Math.max(u.inches.w * limit / item.pixels.w, u.inches.h * limit / item.pixels.h)))
  if (scale > 0.9) return null
  return { w: Math.max(1, Math.round(item.pixels.w * scale)), h: Math.max(1, Math.round(item.pixels.h * scale)) }
}

const pick = (original, ...candidates) =>
  candidates.filter(Boolean).reduce((best, c) => (c.data.length < best.data.length ? c : best), original)

// --- Office ---------------------------------------------------------------

async function slimOffice(bytes, report, { limit, codec, progress = () => {} }) {
  const { files } = openPackage(bytes)
  const decoder = new TextDecoder(), encoder = new TextEncoder()
  const moved = {}      // old path -> new path
  const done = { resized: 0, converted: 0, merged: 0, removed: 0 }

  for (const [first, ...rest] of duplicates(report.items)) {
    for (const copy of rest) {
      moved[copy.path] = first.path
      delete files[copy.path]
      done.merged++
      // the survivor now has to look good everywhere its copies did
      first.uses = [...(first.uses || []), ...(copy.uses || [])]
    }
  }
  for (const i of report.items) {
    if (i.unused && files[i.path]) {
      delete files[i.path]
      done.removed++
    }
  }

  const pictures = limit ? report.items.filter(i => i.kind === 'image' && files[i.path] && /jpeg|png/.test(i.type)) : []
  for (const [n, item] of pictures.entries()) {
    progress(n / pictures.length)
    const info = sniff(item.data)
    if (info.animated || info.channels === 4 || orientation(item.data) !== 1) continue
    const size = target(item, limit)
    const { w, h } = size || item.pixels
    const isPng = item.type === 'image/png'
    if (!size && !isPng) continue
    const original = { data: item.data, type: item.type }
    const same = size && { data: await codec.redraw(item.data, item.type, w, h, item.type, QUALITY), type: item.type }
    let best = pick(original, same)
    if (isPng && !info.alpha) {
      // only trade PNG for JPEG when it's a landslide, which in practice means a photo
      const jpeg = { data: await codec.redraw(item.data, item.type, w, h, 'image/jpeg', QUALITY), type: 'image/jpeg' }
      if (jpeg.data.length < best.data.length * 0.4) best = jpeg
    }
    if (best === original) continue
    if (best.type !== item.type) {
      const path = freeName(files, item.path.replace(/\.[^.]*$/, ''), 'jpeg')
      moved[item.path] = path
      delete files[item.path]
      files[path] = best.data
      done.converted++
    } else {
      files[item.path] = best.data
      done.resized++
    }
  }

  const follow = path => (moved[path] ? follow(moved[path]) : path)
  for (const path of Object.keys(files)) {
    const m = path.match(/^(.*?)_rels\/([^/]*)\.rels$/)
    if (!m) continue
    const before = decoder.decode(files[path])
    const after = before.replace(/(\bTarget\s*=\s*")([^"]*)"/g, (all, start, to) => {
      const from = resolve(m[1] + m[2], to)
      return moved[from] ? `${start}/${follow(from)}"` : all
    })
    if (after !== before) files[path] = encoder.encode(after)
  }
  if (done.converted) {
    const types = decoder.decode(files['[Content_Types].xml'])
    if (!/Extension="jpeg"/i.test(types)) {
      files['[Content_Types].xml'] = encoder.encode(types.replace(/(<Types\b[^>]*>)/, '$1<Default Extension="jpeg" ContentType="image/jpeg"/>'))
    }
  }

  const entries = {}
  // readers expect the content types first
  for (const path of ['[Content_Types].xml', ...Object.keys(files).filter(p => p !== '[Content_Types].xml')]) {
    entries[path] = [files[path], { level: /\.(jpe?g|png|gif|mp4|m4v|mov|mp3|m4a|wmv)$/i.test(path) ? 0 : 9 }]
  }
  return { bytes: zipSync(entries), done }
}

function freeName(files, stem, ext) {
  let name = `${stem}.${ext}`
  for (let n = 2; files[name]; n++) name = `${stem}_${n}.${ext}`
  return name
}

// --- PDF ------------------------------------------------------------------

async function slimPdf(bytes, report, { limit, codec, progress = () => {} }) {
  const { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFRawStream, PDFRef, PDFStream } = await import('pdf-lib')
  const doc = await PDFDocument.load(bytes, { updateMetadata: false })
  const { context } = doc
  const raw = report.pdf
  const done = { resized: 0, converted: 0, merged: 0, removed: 0 }
  const refs = new Map(context.enumerateIndirectObjects().map(([ref]) => [ref.objectNumber, ref]))

  // identical pictures: point everything at the first one
  const swap = new Map()
  for (const group of duplicates(report.items)) {
    const [first, ...rest] = group.filter(i => i.object && !i.maskBytes)
    for (const copy of rest) {
      if (!sameDict(raw, first.object, copy.object)) continue
      swap.set(refs.get(copy.object), refs.get(first.object))
      first.uses = [...first.uses, ...copy.uses]
      done.merged++
    }
  }
  if (swap.size) for (const [, object] of context.enumerateIndirectObjects()) repoint(object)

  function repoint(o) {
    if (o instanceof PDFStream) o = o.dict
    if (o instanceof PDFDict) for (const [k, v] of o.entries()) swap.has(v) ? o.set(k, swap.get(v)) : repoint(v)
    else if (o instanceof PDFArray) for (let i = 0; i < o.size(); i++) { const v = o.get(i); swap.has(v) ? o.set(i, swap.get(v)) : repoint(v) }
  }

  const pictures = limit ? report.items.filter(i => i.kind === 'image' && i.object && !swap.has(refs.get(i.object))) : []
  for (const [n, item] of pictures.entries()) {
    progress(n / pictures.length)
    const ref = refs.get(item.object)
    const stream = ref && context.lookup(ref)
    if (!(stream instanceof PDFRawStream)) continue
    const source = pictureData(raw, item)
    const size = target(item, limit)
    if (!source || (!size && !source.pixels) || (source.jpeg && orientation(source.jpeg) !== 1)) continue
    const { w, h } = size || item.pixels
    const data = source.pixels
      ? await codec.encode(source.pixels, item.pixels.w, item.pixels.h, w, h, QUALITY)
      : await codec.redraw(source.jpeg, 'image/jpeg', w, h, 'image/jpeg', QUALITY, true)
    const now = item.bytes - (item.maskBytes || 0)
    if (data.length > now * (size ? 0.9 : 0.4)) continue

    const dict = stream.dict.clone(context)
    dict.set(PDFName.of('Width'), PDFNumber.of(w))
    dict.set(PDFName.of('Height'), PDFNumber.of(h))
    dict.set(PDFName.of('BitsPerComponent'), PDFNumber.of(8))
    // same numbers, same color space; only grey has to change, since canvases write RGB
    if (source.channels === 1) dict.set(PDFName.of('ColorSpace'), PDFName.of('DeviceRGB'))
    dict.set(PDFName.of('Filter'), PDFName.of('DCTDecode'))
    dict.delete(PDFName.of('DecodeParms'))
    context.assign(ref, PDFRawStream.of(dict, data))
    source.pixels ? done.converted++ : done.resized++
  }

  // drop whatever the document can no longer reach
  const live = new Set()
  const queue = [context.trailerInfo.Root, context.trailerInfo.Info]
  while (queue.length) {
    let o = queue.pop()
    if (o instanceof PDFRef) {
      if (live.has(o)) continue
      live.add(o)
      o = context.lookup(o)
    }
    if (o instanceof PDFStream) o = o.dict
    if (o instanceof PDFDict) queue.push(...o.values())
    else if (o instanceof PDFArray) queue.push(...o.asArray())
  }
  for (const [ref] of context.enumerateIndirectObjects()) {
    if (live.has(ref)) continue
    context.delete(ref)
    done.removed++
  }
  return { bytes: await doc.save({ useObjectStreams: true }), done }
}

function sameDict(raw, a, b) {
  const show = n => JSON.stringify([...raw.lookup(n).value].filter(([k]) => k !== 'Name' && k !== 'Length').sort())
  return show(a) === show(b)
}

/** The picture as something a canvas can take, or null if converting it might change how it looks. */
export function pictureData(raw, item) {
  const obj = raw.objects.get(item.object)
  const d = obj.value
  if (d.has('Decode') || Array.isArray(raw.get(d.get('Mask'))) || raw.get(d.get('ImageMask')) === true) return null
  if (raw.get(d.get('SMask'))?.has?.('Matte')) return null
  const space = raw.get(d.get('ColorSpace'))
  const channels = space === '/DeviceRGB' ? 3 : space === '/DeviceGray' ? 1
    : Array.isArray(space) && space[0] === '/ICCBased' ? raw.get(raw.get(space[1])?.get('N'))
    : Array.isArray(space) && space[0] === '/CalRGB' ? 3 : Array.isArray(space) && space[0] === '/CalGray' ? 1 : 0
  if (channels !== 1 && channels !== 3) return null

  const filters = [raw.get(d.get('Filter')) ?? []].flat()
  if (item.type === 'image/jpeg') {
    return filters.length === 1 && sniff(item.data)?.channels === channels ? { jpeg: item.data, channels } : null
  }
  if (raw.get(d.get('BitsPerComponent')) !== 8) return null
  const data = raw.decode(obj)
  const { w, h } = item.pixels
  if (!data || data.length < w * h * channels) return null
  const pixels = new Uint8ClampedArray(w * h * 4)
  for (let i = 0, from = 0; i < pixels.length; i += 4, from += channels) {
    pixels[i] = data[from]
    pixels[i + 1] = data[channels === 3 ? from + 1 : from]
    pixels[i + 2] = data[channels === 3 ? from + 2 : from]
    pixels[i + 3] = 255
  }
  return { pixels, channels }
}
