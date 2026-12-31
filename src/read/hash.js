// FNV-1a over the whole buffer plus its length. This only has to tell two
// pictures in the same file apart, and callers compare the bytes anyway.
export function hash(bytes) {
  let h = 0x811c9dc5
  for (let i = 0; i < bytes.length; i++) h = Math.imul(h ^ bytes[i], 0x01000193)
  return `${bytes.length}:${(h >>> 0).toString(36)}`
}

export const sameBytes = (a, b) => a.length === b.length && a.every((x, i) => x === b[i])
