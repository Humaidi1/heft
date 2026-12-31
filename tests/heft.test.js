import assert from 'node:assert/strict'
import { test } from 'node:test'
import { strToU8, unzipSync, zipSync, zlibSync } from 'fflate'
import { findings, ppi } from '../src/findings.js'
import { Unreadable, weigh } from '../src/read/index.js'
import { sniff } from '../src/read/image.js'
import { slim } from '../src/slim.js'
import { layout } from '../src/treemap.js'

const EMU = 914400

// --- fixtures -------------------------------------------------------------

/** A JPEG header that says w x h, padded with noise so it neither compresses nor repeats. */
function jpeg(w, h, length = 60_000, seed = 1) {
  const b = new Uint8Array(length)
  for (let i = 0; i < length; i++) b[i] = (seed = (seed * 16807) % 2147483647) & 0x7f
  b.set([0xff, 0xd8, 0xff, 0xc0, 0, 17, 8, h >> 8, h & 255, w >> 8, w & 255, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1, 0xff, 0xd9])
  return b
}

const rels = list => strToU8(`<Relationships>${list.map(([id, type, to]) => `<Relationship Id="${id}" Type="http://x/${type}" Target="${to}"/>`).join('')}</Relationships>`)
const pic = (id, cx, cy, crop = '') => `<p:pic><p:blipFill><a:blip r:embed="${id}"/>${crop}</p:blipFill><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx * EMU}" cy="${cy * EMU}"/></a:xfrm></p:spPr></p:pic>`

function deck(media, slides) {
  const files = {
    '[Content_Types].xml': strToU8('<Types><Default Extension="jpg" ContentType="image/jpeg"/></Types>'),
    'ppt/presentation.xml': strToU8(`<p:presentation><p:sldIdLst>${slides.map((_, i) => `<p:sldId id="${i}" r:id="s${i}"/>`).join('')}</p:sldIdLst><p:sldSz cx="${10 * EMU}" cy="${5 * EMU}"/></p:presentation>`),
    // slide order on screen is the reverse of the file names
    'ppt/_rels/presentation.xml.rels': rels(slides.map((_, i) => [`s${i}`, 'slide', `slides/slide${slides.length - i}.xml`])),
  }
  slides.forEach(({ xml, uses }, i) => {
    const n = slides.length - i
    files[`ppt/slides/slide${n}.xml`] = strToU8(`<p:sld><p:cSld>${xml}</p:cSld></p:sld>`)
    files[`ppt/slides/_rels/slide${n}.xml.rels`] = rels(uses.map(([id, file]) => [id, 'image', `../media/${file}`]))
  })
  for (const [name, data] of Object.entries(media)) files[`ppt/media/${name}`] = data
  return zipSync(files)
}

function pdf(objects, { trailer = '/Root 1 0 R', tail = '' } = {}) {
  const parts = ['%PDF-1.7\n']
  for (const [n, dict, stream] of objects) {
    parts.push(`${n} 0 obj\n${stream ? dict.replace('>>', `/Length ${stream.length}>>`) : dict}\n`)
    if (stream) parts.push('stream\n', stream, '\nendstream\n')
    parts.push('endobj\n')
  }
  parts.push(`trailer\n<<${trailer}>>\n%%EOF\n${tail}`)
  return join(parts)
}

function join(parts) {
  const bytes = parts.map(p => (typeof p === 'string' ? Uint8Array.from(p, c => c.charCodeAt(0)) : p))
  const out = new Uint8Array(bytes.reduce((n, b) => n + b.length, 0))
  bytes.reduce((at, b) => (out.set(b, at), at + b.length), 0)
  return out
}

const onePage = (content, photo, extra = []) => [
  [1, '<</Type/Catalog/Pages 2 0 R>>'],
  [2, '<</Type/Pages/Kids[3 0 R]/Count 1/Resources<</XObject<</Im0 5 0 R>>>>>>'],
  [3, '<</Type/Page/Parent 2 0 R/Contents 4 0 R>>'],
  [4, '<</Filter/FlateDecode>>', zlibSync(strToU8(content))],
  [5, '<</Type/XObject/Subtype/Image/Width 1440/Height 720/ColorSpace/DeviceRGB/BitsPerComponent 8/Filter/DCTDecode>>', photo],
  ...extra,
]

const weighed = bytes => {
  const report = weigh(bytes)
  assert.equal(report.items.reduce((n, i) => n + i.bytes, 0), bytes.length, 'every byte is accounted for')
  return report
}
const only = (report, kind) => report.items.filter(i => i.kind === kind)

// stands in for the browser's canvas
const codec = {
  redraw: async (_, type, w, h) => jpeg(w, h, 5000, w),
  encode: async (_, w, h, outW, outH) => jpeg(outW, outH, 5000, outW),
}

// --- Office ---------------------------------------------------------------

test('slides are numbered by their order in the show, not their file name', () => {
  const report = weighed(deck({ 'a.jpg': jpeg(100, 100) }, [
    { xml: pic('r1', 1, 1), uses: [['r1', 'a.jpg']] },
    { xml: '', uses: [] },
  ]))
  assert.deepEqual(only(report, 'image')[0].where, ['Slide 1'])
})

test('resolution is judged at the largest size a picture is drawn', () => {
  const report = weighed(deck({ 'a.jpg': jpeg(3000, 1500) }, [
    { xml: pic('r1', 2, 1), uses: [['r1', 'a.jpg']] },
    { xml: pic('r1', 10, 5), uses: [['r1', 'a.jpg']] },
  ]))
  assert.equal(ppi(only(report, 'image')[0]), 300)
})

test('a crop counts against the whole picture, not the visible part', () => {
  const report = weighed(deck({ 'a.jpg': jpeg(2000, 1000) }, [
    { xml: pic('r1', 5, 5, '<a:srcRect l="25000" r="25000"/>'), uses: [['r1', 'a.jpg']] },
  ]))
  const [image] = only(report, 'image')
  assert.equal(ppi(image), 200)
  assert.equal(image.uses[0].cropped, 0.5)
  assert.ok(findings(report).some(f => f.id === 'cropped'))
})

test('groups scale the pictures inside them', () => {
  const group = `<p:grpSp><p:grpSpPr><a:xfrm><a:ext cx="${EMU}" cy="${EMU}"/><a:chExt cx="${4 * EMU}" cy="${4 * EMU}"/></a:xfrm></p:grpSpPr>${pic('r1', 4, 4)}</p:grpSp>`
  const report = weighed(deck({ 'a.jpg': jpeg(500, 500) }, [{ xml: group, uses: [['r1', 'a.jpg']] }]))
  assert.equal(ppi(only(report, 'image')[0]), 500)
})

test('slimming merges copies, drops leftovers and keeps every link working', async () => {
  const same = jpeg(4000, 2000)
  const bytes = deck({ 'a.jpg': same, 'b.jpg': same.slice(), 'gone.jpg': jpeg(10, 10, 30_000, 7) }, [
    { xml: pic('r1', 4, 2), uses: [['r1', 'a.jpg']] },
    { xml: pic('r1', 8, 4), uses: [['r1', 'b.jpg']] },
  ])
  const report = weighed(bytes)
  assert.deepEqual(findings(report).map(f => f.id).sort(), ['copies', 'oversized', 'unused'])

  const { bytes: out } = await slim(bytes, report, { limit: 150, codec })
  const files = unzipSync(out)
  const media = Object.keys(files).filter(f => f.includes('/media/'))
  assert.equal(media.length, 1)
  // sized for the bigger of the two places it now has to serve
  assert.equal(sniff(files[media[0]]).w, 1200)
  const after = weighed(out)
  assert.deepEqual(only(after, 'image')[0].where, ['Slide 1', 'Slide 2'])
})

test('with no size limit, pictures come through untouched', async () => {
  const photo = jpeg(4000, 2000)
  const bytes = deck({ 'a.jpg': photo }, [{ xml: pic('r1', 1, 1), uses: [['r1', 'a.jpg']] }])
  const { bytes: out } = await slim(bytes, weigh(bytes), { limit: 0, codec })
  assert.deepEqual(unzipSync(out)['ppt/media/a.jpg'], photo)
})

test('a picture whose drawn size is unknown is never resized', async () => {
  const photo = jpeg(4000, 2000)
  const bytes = deck({ 'a.jpg': photo }, [{ xml: '<v:imagedata r:id="r1"/>', uses: [['r1', 'a.jpg']] }])
  const { bytes: out } = await slim(bytes, weigh(bytes), { limit: 150, codec })
  assert.deepEqual(unzipSync(out)['ppt/media/a.jpg'], photo)
})

// --- PDF ------------------------------------------------------------------

test('finds what a picture is drawn at through nested transforms', () => {
  const report = weighed(pdf(onePage('q .5 0 0 .5 0 0 cm q 288 0 0 144 10 10 cm /Im0 Do Q Q', jpeg(1440, 720))))
  const [image] = only(report, 'image')
  assert.equal(ppi(image), 720)
  assert.deepEqual(image.where, ['Page 1'])
})

test('strings and inline images are not mistaken for operators', () => {
  const content = '(\\) 9 0 0 9 0 0 cm) Tj BI /W 1 /H 1 ID 5 0 0 5 0 0 cm EI q 144 0 0 72 0 0 cm /Im0 Do Q'
  assert.equal(ppi(only(weighed(pdf(onePage(content, jpeg(1440, 720)))), 'image')[0]), 720)
})

test('a replaced object is an old version, and so is one nothing points to', () => {
  const first = pdf(onePage('q 72 0 0 72 0 0 cm /Im0 Do Q', jpeg(1440, 720)))
  const second = pdf([[2, '<</Type/Pages/Kids[3 0 R]/Count 1>>'], [3, '<</Type/Page/Parent 2 0 R>>']])
  const report = weighed(join([first, second]))
  const old = only(report, 'old')
  assert.deepEqual(old.map(i => i.name).sort(), ['Earlier versions of this file', 'Objects nothing points to'])
  assert.ok(old.some(i => i.bytes > 60_000), 'the photo from the deleted page is still in there')
  assert.equal(findings(report)[0].id, 'old')
})

test('a wrong /Length does not throw the count off', () => {
  const bytes = pdf(onePage('q Q', jpeg(1440, 720)))
  const text = Buffer.from(bytes).toString('latin1').replace('/Length 60000', '/Length 99   ')
  weighed(Uint8Array.from(text, c => c.charCodeAt(0)))
})

test('slimming a PDF resizes its pictures and removes old versions', async () => {
  const first = pdf(onePage('q 144 0 0 72 0 0 cm /Im0 Do Q', jpeg(1440, 720), [[6, '<</Private(secret)>>']]))
  const report = weighed(first)
  const { bytes: out } = await slim(first, report, { limit: 150, codec })
  const after = weighed(out)
  assert.equal(after.pages, 1)
  assert.deepEqual(only(after, 'image')[0].pixels, { w: 300, h: 150 })
  assert.equal(only(after, 'old').length, 0)
  assert.ok(!Buffer.from(out).includes('secret'))
})

test('signed and encrypted files are weighed but never rewritten', () => {
  const signed = pdf(onePage('', jpeg(9, 9), [[6, '<</ByteRange [0 1 2 3]>>']]))
  assert.throws(() => slim(signed, weigh(signed), { limit: 150, codec }), /signed/)
  const locked = pdf(onePage('', jpeg(9, 9), [[6, '<</Filter/Standard>>']]), { trailer: '/Root 1 0 R/Encrypt 6 0 R' })
  assert.throws(() => slim(locked, weighed(locked), { limit: 150, codec }), /encrypted/)
})

// --- the rest -------------------------------------------------------------

test('says something useful about files it cannot read', () => {
  assert.throws(() => weigh(strToU8('hello')), Unreadable)
  assert.throws(() => weigh(zipSync({ 'a.txt': strToU8('hi') })), /not a PowerPoint/)
  assert.throws(() => weigh(Uint8Array.from([0xd0, 0xcf, 0x11, 0xe0, 0, 0])), /before 2007/)
})

test('treemap areas match sizes and tiles fill the space', () => {
  const items = [600, 300, 80, 15, 5].map((bytes, i) => ({ id: i, kind: i % 2 ? 'font' : 'image', bytes }))
  const boxes = layout(items, 500, 200)
  for (const { item, w, h } of boxes) assert.ok(Math.abs(w * h - item.bytes * 100) < 1e-6)
  assert.ok(boxes.every(b => b.x >= -1e-9 && b.y >= -1e-9 && b.x + b.w <= 500 + 1e-6 && b.y + b.h <= 200 + 1e-6))
})
