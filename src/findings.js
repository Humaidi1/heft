// Turns a weighing into the few sentences worth reading, biggest saving first.

import { sameBytes } from './read/hash.js'

export const PRINT = 220    // pixels per inch that still looks sharp on paper

export function ppi(item) {
  const drawn = (item.uses || []).filter(u => u.inches)
  if (!item.pixels || !drawn.length || drawn.length < item.uses.length) return null
  // judged by the largest place it appears
  return Math.min(...drawn.map(u => Math.max(item.pixels.w / u.inches.w, item.pixels.h / u.inches.h)))
}

export function duplicates(items) {
  const groups = {}
  for (const i of items) if (i.hash) (groups[i.hash] ??= []).push(i)
  return Object.values(groups)
    .filter(g => g.length > 1 && g.every(i => !i.data || sameBytes(i.data, g[0].data)))
}

const sum = items => items.reduce((n, i) => n + i.bytes, 0)
const count = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`

export function findings(report) {
  const { items, format, total } = report
  const found = []
  const add = (id, list, saves, title, body) => {
    if (list.length && saves > Math.max(total * 0.005, 2048)) found.push({ id, items: list.map(i => i.id), saves, title, body })
  }
  const images = items.filter(i => i.kind === 'image')
  const paged = format === 'pdf' ? 'page' : 'slide'

  const huge = images.filter(i => ppi(i) > PRINT * 1.5)
  add('oversized', huge, huge.reduce((n, i) => n + i.bytes * (1 - (PRINT / ppi(i)) ** 2), 0),
    `${count(huge.length, 'picture has', 'pictures have')} far more pixels than ${huge.length === 1 ? 'it shows' : 'they show'}`,
    `The sharpest is drawn at ${Math.round(Math.max(...huge.map(ppi))).toLocaleString('en')} pixels per inch. Print needs about ${PRINT}, and a screen needs less.`)

  const copies = duplicates(images)
  add('copies', copies.flat(), copies.reduce((n, g) => n + sum(g.slice(1)), 0),
    `The same picture is stored more than once`,
    copies.length === 1 ? `${copies[0].length} identical copies. One would do.` : `${count(copies.length, 'picture')} with ${copies.flat().length} copies between them.`)

  const png = images.filter(i => i.type === 'image/png' && i.bytes > 300_000 && !huge.includes(i))
  add('png', png, sum(png) * 0.6,
    `${count(png.length, 'large picture is', 'large pictures are')} saved as PNG`,
    'PNG is right for logos and screenshots. A photo is usually several times smaller as JPEG.')

  const cropped = images.filter(i => i.uses?.length && i.uses.every(u => u.cropped > 0.2))
  add('cropped', cropped, cropped.reduce((n, i) => n + i.bytes * Math.min(...i.uses.map(u => u.cropped)), 0),
    `Cropped-out parts are still in the file`,
    'Cropping only hides them. Anyone you send this to can undo the crop and see the whole picture. To remove them, use Compress Pictures in Office and tick “Delete cropped areas”.')

  const old = items.filter(i => i.kind === 'old')
  add('old', old, sum(old),
    'Old content was never removed',
    'Saving a PDF often adds the new version after the old one. What was there before is still in the file, and can be recovered.')

  const unused = images.concat(items.filter(i => i.kind === 'media')).filter(i => i.unused)
  add('unused', unused, sum(unused), `${count(unused.length, 'file is', 'files are')} left over and used nowhere`, `No ${paged} refers to ${unused.length === 1 ? 'it' : 'them'}.`)

  const fonts = items.filter(i => i.kind === 'font' && i.subset === false && i.bytes > 50_000)
  add('fonts', fonts, sum(fonts) * 0.8,
    `${count(fonts.length, 'font is', 'fonts are')} embedded whole`,
    'Most programs can embed only the characters you used. Look for “subset fonts” when you export.')

  const books = items.filter(i => i.kind === 'embedded' && /\.xls[xmb]?$/.test(i.path || ''))
  add('workbooks', books, sum(books),
    `${count(books.length, 'chart carries', 'charts carry')} a whole workbook`,
    'Anyone can open the chart’s data and read every sheet, not just the numbers you plotted. Paste the chart as a picture if that matters.')

  const media = items.filter(i => i.kind === 'media' && !i.unused)
  add('media', media, sum(media) * 0.5,
    `${count(media.length, 'video or sound clip makes', 'video and sound clips make')} up ${Math.round(sum(media) / total * 100)}% of the file`,
    'Heft leaves these alone. In PowerPoint, File > Info > Compress Media shrinks them.')

  return found.sort((a, b) => b.saves - a.saves)
}
