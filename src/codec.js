// Picture decoding and encoding, done by the browser itself.

const surface = (w, h) => new OffscreenCanvas(w, h)

/** `raw` keeps color numbers untouched, for formats that store the profile elsewhere. */
export async function redraw(bytes, type, w, h, outType, quality, raw = false) {
  const bitmap = await createImageBitmap(new Blob([bytes], { type }), raw ? { colorSpaceConversion: 'none' } : undefined)
  const out = await shrink(bitmap, bitmap.width, bitmap.height, w, h, outType, quality)
  bitmap.close()
  return out
}

export async function encode(pixels, w, h, outW, outH, quality) {
  const full = surface(w, h)
  full.getContext('2d').putImageData(new ImageData(pixels, w, h), 0, 0)
  return shrink(full, w, h, outW, outH, 'image/jpeg', quality)
}

async function shrink(source, w, h, outW, outH, type, quality) {
  // halve until close: one big jump makes some browsers skip pixels and shimmer
  while (w > outW * 2 && h > outH * 2) {
    const nw = Math.ceil(w / 2), nh = Math.ceil(h / 2)
    source = draw(source, w, h, nw, nh)
    w = nw
    h = nh
  }
  const blob = await draw(source, w, h, outW, outH).convertToBlob({ type, quality })
  return new Uint8Array(await blob.arrayBuffer())
}

function draw(source, w, h, outW, outH) {
  const canvas = surface(outW, outH)
  const ctx = canvas.getContext('2d')
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(source, 0, 0, w, h, 0, 0, outW, outH)
  return canvas
}
