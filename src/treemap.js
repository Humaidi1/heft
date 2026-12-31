// Squarified treemap (Bruls, Huizing and van Wijk, 2000): lay rows along the
// shorter side, and start a new row as soon as the tiles would get skinnier.

export function squarify(items, x, y, w, h) {
  const out = []
  const total = items.reduce((n, i) => n + i.bytes, 0)
  if (!total || w <= 0 || h <= 0) return out
  const scale = (w * h) / total
  const queue = items.map(item => ({ item, area: item.bytes * scale })).sort((a, b) => b.area - a.area)

  while (queue.length) {
    const side = Math.min(w, h)
    const row = [queue.shift()]
    let sum = row[0].area
    while (queue.length && worst([...row, queue[0]], sum + queue[0].area, side) <= worst(row, sum, side)) {
      sum += queue[0].area
      row.push(queue.shift())
    }
    const depth = sum / side
    let along = 0
    for (const { item, area } of row) {
      const length = area / depth
      out.push(w >= h ? { item, x, y: y + along, w: depth, h: length } : { item, x: x + along, y, w: length, h: depth })
      along += length
    }
    if (w >= h) { x += depth; w -= depth } else { y += depth; h -= depth }
  }
  return out
}

function worst(row, sum, side) {
  const s = (sum / side) ** 2
  return Math.max(...row.map(({ area }) => Math.max(s / area, area / s)))
}

/** Kinds first, then the items in each, so that colors sit together. */
export function layout(items, w, h) {
  const total = items.reduce((n, i) => n + i.bytes, 0)
  const kinds = {}
  for (const item of items) if (item.bytes > 0) (kinds[item.kind] ??= []).push(item)

  const groups = Object.entries(kinds).map(([kind, list]) => {
    // tiles too small to hit become one
    const small = list.filter(i => i.bytes < total * 0.0012)
    const shown = small.length > 1
      ? [...list.filter(i => !small.includes(i)), { id: `rest-${kind}`, kind, name: `${small.length} smaller items`, rest: small, bytes: small.reduce((n, i) => n + i.bytes, 0) }]
      : list
    return { kind, list: shown, bytes: list.reduce((n, i) => n + i.bytes, 0) }
  })
  return squarify(groups, 0, 0, w, h).flatMap(g => squarify(g.item.list, g.x, g.y, g.w, g.h))
}
