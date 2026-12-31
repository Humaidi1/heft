// Just enough XML for Office parts. They are machine-written, so there are no
// surprises like internal DTDs, and DOMParser isn't around when the tests run.

const TOKEN = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[[\s\S]*?\]\]>|<(\/?)([^\s/>]+)((?:\s+[^\s=]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/g
const ATTR = /([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g
const ENTITIES = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" }

const unescape = s => s.replace(/&(#x?[\da-f]+|\w+);/gi, (all, e) =>
  e[0] !== '#' ? ENTITIES[e] ?? all : String.fromCodePoint(e[1] === 'x' ? parseInt(e.slice(2), 16) : +e.slice(1)))

export function parseXml(text) {
  const root = { name: '', attrs: {}, children: [], parent: null }
  let node = root
  for (const [, closing, name, attrs, empty] of text.matchAll(TOKEN)) {
    if (!name) continue
    if (closing) {
      if (node.parent) node = node.parent
      continue
    }
    const child = { name, attrs: {}, children: [], parent: node }
    for (const [, key, a, b] of attrs.matchAll(ATTR)) child.attrs[key] = unescape(a ?? b)
    node.children.push(child)
    if (!empty) node = child
  }
  return root
}

export const local = node => node.name.slice(node.name.indexOf(':') + 1)

export const child = (node, name) => node?.children.find(c => local(c) === name)

export function* descendants(node) {
  for (const c of node.children) {
    yield c
    yield* descendants(c)
  }
}
