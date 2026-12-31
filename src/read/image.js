// Read a picture's type and pixel size from its first few bytes.

const u16 = (b, i) => (b[i] << 8) | b[i + 1]
const u32 = (b, i) => u16(b, i) * 65536 + u16(b, i + 2)
const u16le = (b, i) => b[i] | (b[i + 1] << 8)
const ascii = (b, i, n) => String.fromCharCode(...b.subarray(i, i + n))

export function sniff(b) {
  if (b[0] === 0xff && b[1] === 0xd8) return { type: 'image/jpeg', ...jpegSize(b) }
  if (ascii(b, 1, 3) === 'PNG') return { type: 'image/png', w: u32(b, 16), h: u32(b, 20), alpha: pngHasAlpha(b), animated: hasChunk(b, 'acTL') }
  if (ascii(b, 0, 3) === 'GIF') return { type: 'image/gif', w: u16le(b, 6), h: u16le(b, 8) }
  if (ascii(b, 0, 2) === 'BM') return { type: 'image/bmp', w: u16le(b, 18), h: u16le(b, 22) }
  if (ascii(b, 8, 4) === 'WEBP') return { type: 'image/webp' }
  if (ascii(b, 0, 2) === 'II' || ascii(b, 0, 2) === 'MM') return { type: 'image/tiff' }
  return null
}

function jpegSize(b) {
  for (let i = 2; i < b.length - 9;) {
    if (b[i] !== 0xff) { i++; continue }
    const marker = b[i + 1]
    // every SOFn except DHT, JPG and DAC, which share the range
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { w: u16(b, i + 7), h: u16(b, i + 5), channels: b[i + 9] }
    }
    i += marker === 0xff ? 1 : marker >= 0xd0 && marker <= 0xd9 ? 2 : 2 + u16(b, i + 2)
  }
  return {}
}

function hasChunk(b, wanted) {
  for (let i = 8; i < b.length - 8; i += 12 + u32(b, i)) {
    const name = ascii(b, i + 4, 4)
    if (name === wanted) return true
    if (name === 'IDAT') return false
  }
  return false
}

const pngHasAlpha = b => b[25] === 4 || b[25] === 6 || hasChunk(b, 'tRNS')

/** Phone photos can be stored sideways with a note to rotate them. 1 means upright. */
export function orientation(b) {
  for (let i = 2; b[i] === 0xff && i < b.length - 12; i += 2 + u16(b, i + 2)) {
    if (b[i + 1] !== 0xe1 || ascii(b, i + 4, 4) !== 'Exif') continue
    const tiff = i + 10
    const little = b[tiff] === 0x49
    const short = at => (little ? u16le(b, at) : u16(b, at))
    const ifd = tiff + (little ? short(tiff + 4) : short(tiff + 6))
    for (let n = 0; n < short(ifd); n++) {
      const entry = ifd + 2 + n * 12
      if (short(entry) === 0x112) return short(entry + 8)
    }
  }
  return 1
}
