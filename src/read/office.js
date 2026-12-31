// PowerPoint, Word and Excel files are zips of XML plus media. The compressed
// size of each entry is what it really costs, and the .rels files say who uses it.

import { unzipSync } from 'fflate'
import { child, descendants, local, parseXml } from './xml.js'
import { hash } from './hash.js'
import { sniff } from './image.js'

const EMU = 914400
const decoder = new TextDecoder()

const EXT = path => path.slice(path.lastIndexOf('.') + 1).toLowerCase()
const IMAGES = new Set(['png', 'jpg', 'jpeg', 'jfif', 'gif', 'bmp', 'tif', 'tiff', 'webp', 'emf', 'wmf', 'svg', 'wdp', 'heic'])
const MEDIA = new Set(['mp4', 'mov', 'm4v', 'avi', 'wmv', 'mpg', 'mpeg', 'mp3', 'm4a', 'wav', 'wma', 'aac', 'webm', 'mkv'])

export function openPackage(bytes) {
  const sizes = {}
  const files = unzipSync(bytes, {
    filter(f) {
      sizes[f.name] = f.size
      return !f.name.endsWith('/')
    },
  })
  const text = path => files[path] && decoder.decode(files[path])
  return { files, sizes, text, rels: readRels(files, text) }
}

export function resolve(from, target) {
  if (target[0] === '/') return target.slice(1)
  const out = from.split('/').slice(0, -1)
  for (const part of target.split('/')) part === '..' ? out.pop() : part !== '.' && out.push(part)
  return out.join('/')
}

function readRels(files, text) {
  const rels = {}
  for (const path of Object.keys(files)) {
    const m = path.match(/^(.*?)_rels\/([^/]*)\.rels$/)
    if (!m) continue
    const owner = m[1] + m[2]
    rels[owner] = {}
    for (const node of descendants(parseXml(text(path)))) {
      const { Id, Target, TargetMode, Type } = node.attrs
      if (!Id || TargetMode === 'External') continue
      let target = Target
      try { target = decodeURI(Target) } catch { /* a stray % is just a % */ }
      rels[owner][Id] = { path: resolve(owner, target), type: (Type || '').split('/').pop() }
    }
  }
  return rels
}

export function readOffice(bytes) {
  const pkg = openPackage(bytes)
  const { files, sizes, rels, text } = pkg
  const app = files['ppt/presentation.xml'] ? 'pptx' : files['word/document.xml'] ? 'docx' : files['xl/workbook.xml'] ? 'xlsx' : null
  if (!app) return null

  const names = nameParts(app, pkg)
  const uses = findPictures(app, pkg)
  const usedBy = {}
  for (const [owner, targets] of Object.entries(rels)) {
    for (const { path } of Object.values(targets)) (usedBy[path] ??= new Set()).add(owner)
  }

  const items = []
  const small = { bytes: 0, count: 0 }
  for (const path of Object.keys(files)) {
    const size = sizes[path]
    const ext = EXT(path)
    const kind = kindOf(path, ext)
    const item = { id: path, kind, bytes: size, name: names[path] || path.split('/').pop(), path }

    if (kind === 'image' || kind === 'media') {
      const data = files[path]
      const info = kind === 'image' ? sniff(data) : null
      Object.assign(item, { data, type: info?.type, hash: hash(data) })
      if (info?.w) item.pixels = { w: info.w, h: info.h }
      if (ext === 'svg') item.type = 'image/svg+xml'
      item.uses = uses[path] || []
      item.where = placesOf(path, usedBy, names)
      item.unused = !usedBy[path] && !/thumbnail/.test(path)
      if (/thumbnail/.test(path)) item.name = 'Preview thumbnail'
    } else if (kind === 'text' && size < bytes.length * 0.01) {
      small.bytes += size
      small.count++
      continue
    } else {
      item.where = placesOf(path, usedBy, names)
    }
    items.push(item)
  }
  if (small.count) items.push({ id: 'small', kind: 'text', bytes: small.bytes, name: 'Text and formatting', count: small.count })

  const counted = items.reduce((sum, i) => sum + i.bytes, 0)
  items.push({ id: 'zip', kind: 'overhead', bytes: bytes.length - counted, name: 'Zip index' })
  return { format: app, total: bytes.length, items }
}

function kindOf(path, ext) {
  if (/\/fonts\//.test(path) || ext === 'fntdata' || ext === 'odttf') return 'font'
  if (/\/embeddings\//.test(path)) return 'embedded'
  if (IMAGES.has(ext)) return 'image'
  if (MEDIA.has(ext)) return 'media'
  return 'text'
}

// --- what a person would call each part -----------------------------------

function nameParts(app, { files, rels, text }) {
  const names = {}
  if (app === 'pptx') {
    // slide7.xml is the seventh slide ever made, not the seventh slide
    const list = parseXml(text('ppt/presentation.xml'))
    let n = 0
    for (const node of descendants(list)) {
      if (local(node) !== 'sldId') continue
      const target = rels['ppt/presentation.xml']?.[node.attrs['r:id']]
      if (target) names[target.path] = `Slide ${++n}`
    }
  }
  if (app === 'xlsx') {
    for (const node of descendants(parseXml(text('xl/workbook.xml')))) {
      const target = local(node) === 'sheet' && rels['xl/workbook.xml']?.[node.attrs['r:id']]
      if (target) names[target.path] = `Sheet “${node.attrs.name}”`
    }
  }
  const patterns = [
    [/slideLayouts\/slideLayout\d+\.xml$/, 'Slide layout'],
    [/slideMasters\/slideMaster\d+\.xml$/, 'Slide master'],
    [/notesSlides\//, 'Speaker notes'],
    [/word\/document\.xml$/, 'Document text'],
    [/word\/header\d*\.xml$/, 'Header'],
    [/word\/footer\d*\.xml$/, 'Footer'],
    [/sharedStrings\.xml$/, 'Text used in cells'],
    [/xl\/styles\.xml$/, 'Cell styles'],
    [/pivotCacheRecords\d+\.xml$/, 'Pivot table’s copy of its data'],
    [/vbaProject\.bin$/, 'Macros'],
    [/embeddings\/.*\.xlsx$/, 'Workbook behind a chart'],
    [/embeddings\//, 'Embedded file'],
    [/calcChain\.xml$/, 'Calculation order'],
    [/charts\/chart\d*\.xml$/, 'Chart'],
    [/diagrams\//, 'SmartArt'],
    [/\/fonts\/font\d+/, 'Embedded font'],
  ]
  for (const path of Object.keys(files)) {
    names[path] ??= patterns.find(([re]) => re.test(path))?.[1]
  }
  return names
}

/** Slides, sheets or layouts that use a part, looking through charts and drawings to reach them. */
function placesOf(path, usedBy, names) {
  const out = new Set()
  const seen = new Set()
  const queue = [...(usedBy[path] || [])]
  while (queue.length) {
    const owner = queue.pop()
    if (seen.has(owner)) continue
    seen.add(owner)
    if (/^(Slide|Sheet|Speaker|Document|Header|Footer)/.test(names[owner] || '')) out.add(names[owner])
    else queue.push(...(usedBy[owner] || []))
  }
  return [...out].sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
}

// --- how large each picture is drawn --------------------------------------

export function findPictures(app, { files, rels, text }) {
  const uses = {}
  let page = null
  if (app === 'pptx') {
    const size = [...descendants(parseXml(text('ppt/presentation.xml')))].find(n => local(n) === 'sldSz')
    if (size) page = { w: +size.attrs.cx, h: +size.attrs.cy }
  }

  for (const [owner, targets] of Object.entries(rels)) {
    if (!files[owner] || !/\.xml$/.test(owner) || !Object.values(targets).some(t => t.type === 'image')) continue
    walk(parseXml(text(owner)), 1, 1, null)

    function walk(node, sx, sy, box) {
      const kind = local(node)
      if (/^(grpSp|wgp)$/.test(kind)) {
        // shapes in a group are measured in the group's own units
        const xfrm = child(child(node, 'grpSpPr'), 'xfrm')
        const ext = child(xfrm, 'ext')?.attrs
        const inner = child(xfrm, 'chExt')?.attrs
        if (ext && +inner?.cx && +inner?.cy) {
          sx *= ext.cx / inner.cx
          sy *= ext.cy / inner.cy
        }
      } else if (kind === 'bg') {
        box = page
      } else if (kind === 'inline' || kind === 'anchor') {
        const e = child(node, 'extent')?.attrs
        if (e) box = { w: +e.cx, h: +e.cy }
      } else {
        const ext = child(child(child(node, 'spPr'), 'xfrm'), 'ext')?.attrs
        if (ext) box = { w: ext.cx * sx, h: ext.cy * sy }
      }
      if (kind === 'blip' || kind === 'svgBlip') {
        const target = targets[node.attrs['r:embed']]
        if (target) (uses[target.path] ??= []).push(placement(node, box, owner))
      }
      for (const c of node.children) walk(c, sx, sy, box)
    }

    // pictures reached some other way (old VML, say) still count as used, at an unknown size
    for (const { path, type } of Object.values(targets)) {
      if (type === 'image' && !uses[path]?.some(u => u.owner === owner)) (uses[path] ??= []).push({ owner })
    }
  }
  return uses
}

function placement(blip, box, owner) {
  const side = name => Math.max(0, (child(blip.parent, 'srcRect')?.attrs[name] || 0) / 100000)
  const crop = { l: side('l'), t: side('t'), r: side('r'), b: side('b') }
  const seen = { w: 1 - crop.l - crop.r, h: 1 - crop.t - crop.b }
  const cropped = 1 - seen.w * seen.h
  const tiled = child(blip.parent, 'tile')
  if (!box?.w || !box?.h || tiled || seen.w <= 0 || seen.h <= 0) return { owner, cropped }
  // inches the whole picture would cover if the crop were undone
  return { owner, cropped, inches: { w: box.w / EMU / seen.w, h: box.h / EMU / seen.h } }
}
