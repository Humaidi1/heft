import { layout } from './treemap.js'
import { findings, ppi } from './findings.js'
import { Unreadable, weigh } from './read/index.js'
import { pictureData, refusal, slim } from './slim.js'
import * as codec from './codec.js'

const $ = id => document.getElementById(id)
const KINDS = {
  image: 'Pictures', media: 'Video and sound', font: 'Fonts', embedded: 'Embedded files',
  old: 'Old versions', text: 'Text and layout', overhead: 'File structure',
}
const HINTS = {
  150: 'Pictures are resized to 150 pixels per inch, sharp on a laptop or projector.',
  220: 'Pictures are resized to 220 pixels per inch, sharp on paper.',
  0: 'Pictures keep every pixel. Only copies, leftovers and slack are removed.',
}

let current     // { name, bytes, report }
let shown = []  // what the map is drawing now
let scale = 1   // share of the original's area
let previews = new Map()

export function size(n) {
  if (n < 1000) return `${n} bytes`
  if (n < 999_500) return `${Math.round(n / 1000)} KB`
  return `${(n / 1e6).toFixed(n < 99.5e6 ? 1 : 0)} MB`
}

// --- opening --------------------------------------------------------------

async function open(name, bytes) {
  $('name').textContent = name
  $('problem').hidden = $('result').hidden = $('slim').hidden = true
  $('findings').replaceChildren()
  $('findings').hidden = false
  showWeight(bytes.length)
  await new Promise(requestAnimationFrame)

  previews.forEach(url => typeof url === 'string' && URL.revokeObjectURL(url))
  previews = new Map()
  scale = 1
  try {
    current = { name, bytes, report: weigh(bytes) }
  } catch (error) {
    if (!(error instanceof Unreadable)) console.error(error)
    current = null
    $('problem').textContent = error instanceof Unreadable ? error.message : 'Something in this file tripped Heft up. It may be damaged, or it may be a bug worth reporting on GitHub.'
    $('problem').hidden = false
    draw([])
    return
  }
  const { report } = current
  showFindings(findings(report))
  draw(report.items)
  $('slim').hidden = false
  const no = refusal(report)
  $('go').disabled = !!no
  $('go').style.cursor = no ? 'default' : ''
  $('hint').textContent = no || HINTS[$('slim').for.value]
}

/** Heavier files get a heavier, wider number: 100 KB is thin, 50 MB is as black as it goes. */
function showWeight(n) {
  const heft = Math.min(1, Math.max(0, Math.log10(n / 1e5) / 2.7))
  $('weight').textContent = size(n)
  $('weight').style.fontVariationSettings = `'wght' ${Math.round(250 + heft * 650)}, 'wdth' ${Math.round(75 + heft * 50)}`
}

async function openFile(file) {
  if (file) await open(file.name, new Uint8Array(await file.arrayBuffer()))
}

// --- findings -------------------------------------------------------------

function showFindings(list) {
  $('findings').replaceChildren(...list.map((f, i) => {
    const li = document.createElement('li')
    const button = document.createElement('button')
    const title = el('strong', f.title)
    const saves = el('span', size(Math.round(f.saves)), 'saves')
    saves.title = 'Roughly what this wastes'
    button.append(title, saves, el('small', f.body))
    button.setAttribute('aria-expanded', i === 0)
    const pick = on => {
      $('tiles').classList.toggle('pick', on)
      for (const t of $('tiles').children) t.classList.toggle('on', on && f.items.some(id => t.dataset.id === String(id)))
    }
    button.addEventListener('pointerenter', () => scale === 1 && pick(true))
    button.addEventListener('pointerleave', () => pick(false))
    button.addEventListener('focus', () => scale === 1 && button.matches(':focus-visible') && pick(true))
    button.addEventListener('blur', () => pick(false))
    button.addEventListener('click', () => {
      const was = button.getAttribute('aria-expanded') === 'true'
      for (const b of $('findings').querySelectorAll('button')) b.setAttribute('aria-expanded', false)
      button.setAttribute('aria-expanded', !was)
    })
    li.append(button)
    return li
  }))
  if (!list.length) $('findings').append(el('li', 'Nothing is being wasted here. The file is about as big as what’s in it.', 'fine'))
}

// --- the map --------------------------------------------------------------

function draw(items) {
  shown = items
  const { clientWidth, clientHeight } = $('field')
  const side = Math.sqrt(scale)
  const boxes = layout(items, clientWidth * side, clientHeight * side)
  const old = new Map([...$('tiles').children].map(t => [t.dataset.id, t]))

  for (const { item, x, y, w, h } of boxes) {
    const id = String(item.id)
    const tile = old.get(id) || document.createElement('button')
    old.delete(id)
    tile.item = item
    if (!tile.isConnected) {
      tile.className = 'tile'
      tile.dataset.id = id
      tile.dataset.kind = item.kind
      $('tiles').append(tile)
    }
    // shrink towards the bottom left, like something settling
    Object.assign(tile.style, { left: `${x}px`, top: `${clientHeight * (1 - side) + y}px`, width: `${w}px`, height: `${h}px` })
    tile.setAttribute('aria-label', `${label(item)}, ${size(item.bytes)}`)
    tile.replaceChildren()
    if (item.kind === 'image' && w > 14 && h > 14) picture(item).then(p => p && tile.item === item && tile.prepend(p))
    if (w > 92 && h > 34) {
      const text = document.createElement('span')
      text.append(el('b', size(item.bytes)), w > 170 ? ` ${label(item)}` : '')
      tile.append(text)
    }
  }
  old.forEach(t => t.remove())
  $('field').classList.toggle('slimmed', scale < 1)

  const totals = {}
  for (const i of items) totals[i.kind] = (totals[i.kind] || 0) + i.bytes
  const all = items.reduce((n, i) => n + i.bytes, 0)
  $('key').replaceChildren(...Object.entries(totals).sort((a, b) => b[1] - a[1]).map(([kind, n]) => {
    const li = document.createElement('li')
    li.dataset.kind = kind
    li.style.setProperty('--c', `var(--${kind})`)
    const share = n / all * 100
    li.append(el('i'), KINDS[kind], el('b', share < 1 ? 'under 1%' : `${Math.round(share)}%`))
    return li
  }))
}

function label(item) {
  const [first, ...more] = item.where || []
  if (item.kind !== 'image' && item.kind !== 'media' || !first) return item.name
  return more.length ? `${first} and ${more.length} more` : first
}

/** An <img> or <canvas> of the picture, or null when the browser can't show that format. */
async function picture(item) {
  if (!previews.has(item)) previews.set(item, prepare(item))
  const ready = await previews.get(item)
  if (typeof ready === 'string') return Object.assign(new Image(), { src: ready, alt: '', onerror() { this.remove() } })
  if (!ready) return null
  const canvas = document.createElement('canvas')
  canvas.width = ready.width
  canvas.height = ready.height
  canvas.getContext('2d').drawImage(ready, 0, 0)
  return canvas
}

async function prepare(item) {
  if (item.data && /jpeg|png|gif|bmp|webp|svg/.test(item.type)) return URL.createObjectURL(new Blob([item.data], { type: item.type }))
  const from = item.from || current?.report
  if (!item.object || !from?.pdf || from.locked || item.pixels.w * item.pixels.h > 40e6) return null
  const source = pictureData(from.pdf, item)
  if (!source?.pixels) return null
  const { w, h } = item.pixels
  const shrink = Math.min(1, 1000 / Math.max(w, h))
  return createImageBitmap(new ImageData(source.pixels, w, h), { resizeWidth: Math.ceil(w * shrink), resizeHeight: Math.ceil(h * shrink), resizeQuality: 'high' })
}

// --- one item up close ----------------------------------------------------

async function inspect(item) {
  $('detail-name').textContent = item.name === 'Image' ? `Picture on ${label(item).toLowerCase().replace(/^image$/, 'no page')}` : item.name
  const total = shown.reduce((n, i) => n + i.bytes, 0)
  const facts = [['Takes up', `${size(item.bytes)}, ${(item.bytes / total * 100).toFixed(1)}% of the file`]]
  if (item.where?.length) facts.push(['Used on', item.where.slice(0, 12).join(', ') + (item.where.length > 12 ? ` and ${item.where.length - 12} more` : '')])
  else if (item.unused) facts.push(['Used on', 'Nothing. It’s left over from an edit.'])
  if (item.pixels) facts.push(['Stored at', `${item.pixels.w.toLocaleString('en')} × ${item.pixels.h.toLocaleString('en')} pixels`])
  const density = ppi(item)
  if (density) {
    const largest = item.uses.reduce((a, b) => (b.inches.w > a.inches.w ? b : a)).inches
    facts.push(['Drawn at', `${largest.w.toFixed(1)} × ${largest.h.toFixed(1)} inches, which is ${Math.round(density).toLocaleString('en')} pixels per inch`])
  }
  const crop = item.uses?.length && Math.min(...item.uses.map(u => u.cropped))
  if (crop > 0.02) facts.push(['Hidden by cropping', `${Math.round(crop * 100)}% of the picture`])
  if (item.subset !== undefined) facts.push(['Characters', item.subset ? 'Only the ones used' : 'The whole font'])
  if (item.maskBytes) facts.push(['Transparency', size(item.maskBytes)])
  if (item.rest) facts.push(['Largest of them', item.rest.sort((a, b) => b.bytes - a.bytes).slice(0, 6).map(i => `${i.name}, ${size(i.bytes)}`).join('\n')])
  if (item.path && item.kind !== 'text') facts.push(['Name inside the file', item.path])
  $('detail-facts').replaceChildren(...facts.flatMap(([k, v]) => {
    const dd = el('dd', v)
    dd.style.whiteSpace = 'pre-line'
    dd.style.overflowWrap = 'anywhere'
    return [el('dt', k), dd]
  }))
  const look = $('detail-look')
  look.replaceChildren()
  look.style.setProperty('--c', `var(--${item.kind})`)
  const image = item.kind === 'image' && await picture(item)
  look.classList.toggle('solid', !image)
  if (image) look.append(image)
  $('detail').showModal()
}

// --- the smaller copy -----------------------------------------------------

async function makeSmaller() {
  const { name, bytes, report } = current
  const limit = +$('slim').for.value
  const go = $('go')
  go.disabled = true
  go.textContent = 'Working…'
  try {
    // weighed afresh, since slimming edits the report as it merges copies
    const { bytes: out } = await slim(bytes, weigh(bytes), {
      limit, codec, progress: p => { go.textContent = `Working… ${Math.round(p * 100)}%` },
    })
    const after = weigh(out)
    if (after.pages !== report.pages) throw new Error('page count changed')
    if (out.length > bytes.length * 0.98) {
      result(el('p', 'There’s nothing worth saving at this setting, so keep the original.'))
      return
    }
    for (const i of after.items) i.from = after
    scale = out.length / bytes.length
    draw(after.items)
    showWeight(out.length)
    $('findings').hidden = true

    const link = el('a', `Save it, ${size(out.length)}`, 'button')
    link.href = URL.createObjectURL(new Blob([out]))
    link.download = name.replace(/(\.[^.]+)$/, ' (smaller)$1')
    const back = el('button', 'Go back to the original', 'plain')
    back.onclick = () => {
      scale = 1
      draw(report.items)
      showWeight(bytes.length)
      $('result').hidden = true
      $('findings').hidden = $('slim').hidden = false
    }
    result(el('p', `Down from ${size(bytes.length)}, ${Math.round((1 - scale) * 100)}% smaller. The outline on the map is the size it was. Look through the copy before you delete anything.`), link, back)
  } catch (error) {
    console.error(error)
    result(el('p', 'Heft couldn’t make a safe copy of this one, so it made none. Your file is unchanged.'))
  } finally {
    go.disabled = false
    go.textContent = 'Make a smaller copy'
  }
}

function result(...nodes) {
  $('result').replaceChildren(...nodes)
  $('result').hidden = false
  $('slim').hidden = nodes.length > 1
}

function el(tag, text, className) {
  const node = document.createElement(tag)
  if (text !== undefined) node.textContent = text
  if (className) node.className = className
  return node
}

// --- wiring ---------------------------------------------------------------

$('file').addEventListener('change', e => { openFile(e.target.files[0]); e.target.value = '' })
$('tiles').addEventListener('click', e => { const t = e.target.closest('.tile'); if (t) inspect(t.item) })
$('slim').addEventListener('change', () => { $('hint').textContent = HINTS[$('slim').for.value] })
$('slim').addEventListener('submit', e => { e.preventDefault(); makeSmaller() })
$('detail').addEventListener('click', e => { if (e.target === $('detail')) $('detail').close() })

let inside = 0
const hasFile = e => e.dataTransfer?.types.includes('Files')
addEventListener('dragenter', e => { if (hasFile(e)) { inside++; $('drop').hidden = false } })
addEventListener('dragleave', e => { if (hasFile(e) && --inside <= 0) { inside = 0; $('drop').hidden = true } })
addEventListener('dragover', e => e.preventDefault())
addEventListener('drop', e => {
  e.preventDefault()
  inside = 0
  $('drop').hidden = true
  openFile(e.dataTransfer.files[0])
})
new ResizeObserver(() => shown.length && draw(shown)).observe($('field'))

const response = await fetch('/field-season.pptx')
if (!current && response.ok) await open('field-season.pptx, a sample', new Uint8Array(await response.arrayBuffer()))
