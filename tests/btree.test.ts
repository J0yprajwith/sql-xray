import assert from 'node:assert/strict'
import { test } from 'node:test'
import { random } from '../src/data/tiffin.ts'
import { BPlusTree } from '../src/engine/btree.ts'

/** Checks the rules every B+ tree must keep, and returns all keys in leaf order. */
function check(tree: BPlusTree) {
  const depths = new Set<number>()
  const leaves: any[] = []
  const visit = (node: any, depth: number, lo: any, hi: any) => {
    assert.ok(node.keys.length <= tree.order, 'node is overfull')
    if (node !== tree.root) assert.ok(node.keys.length >= Math.floor(tree.order / 2), 'node is less than half full')
    for (let i = 1; i < node.keys.length; i++) assert.ok(node.keys[i - 1] <= node.keys[i], 'keys are out of order')
    for (const key of node.keys) {
      if (lo !== undefined) assert.ok(key >= lo, 'key is smaller than its separator')
      if (hi !== undefined) assert.ok(key <= hi, 'key is larger than its separator')
    }
    if (node.leaf) {
      depths.add(depth)
      leaves.push(node)
      return
    }
    assert.equal(node.children.length, node.keys.length + 1)
    node.children.forEach((child: any, i: number) => visit(child, depth + 1, node.keys[i - 1] ?? lo, node.keys[i] ?? hi))
  }
  visit(tree.root, 1, undefined, undefined)
  assert.deepEqual([...depths], [tree.height], 'leaves are at different depths')
  leaves.forEach((leaf, i) => {
    assert.equal(leaf.next, leaves[i + 1] ?? null, 'leaf chain is broken')
    assert.equal(leaf.prev, leaves[i - 1] ?? null, 'leaf chain is broken going back')
  })
  return leaves.flatMap((l) => l.keys)
}

for (const order of [3, 4, 5, 32]) {
  test(`B+ tree of order ${order} stays balanced and answers every kind of range`, () => {
    const next = random(order)
    const tree = new BPlusTree(order)
    const entries: [number, number][] = []
    for (let row = 0; row < 1200; row++) {
      const key = Math.floor(next() * 150) // about 8 duplicates per key, so runs cross leaf edges
      tree.insert(key, row)
      entries.push([key, row])
      if (row % 97 === 0) check(tree)
    }
    entries.sort((a, b) => a[0] - b[0] || a[1] - b[1])
    assert.deepEqual(check(tree), entries.map(([k]) => k))
    assert.equal(tree.size, 1200)

    for (let i = 0; i < 400; i++) {
      const lo = next() < 0.2 ? undefined : Math.floor(next() * 170) - 10
      const hi = next() < 0.2 ? undefined : (lo ?? 0) + Math.floor(next() * 40)
      const [loOpen, hiOpen] = [next() < 0.5, next() < 0.5]
      const found: number[] = []
      tree.scan({ lo, hi, loOpen, hiOpen }, (row) => (found.push(row), true))
      const want = entries
        .filter(([k]) => (lo === undefined || (loOpen ? k > lo : k >= lo)) && (hi === undefined || (hiOpen ? k < hi : k <= hi)))
        .map(([, row]) => row)
      const back: number[] = []
      tree.scanBack({ lo, hi, loOpen, hiOpen }, (row) => (back.push(row), true))
      assert.deepEqual(back, found.toReversed(), 'reading backwards gives the same rows in reverse')
      assert.deepEqual(found.sort((a, b) => a - b), want.sort((a, b) => a - b), `${loOpen ? '(' : '['}${lo}, ${hi}${hiOpen ? ')' : ']'}`)
    }
  })
}

for (const order of [3, 4, 5, 32]) {
  test(`B+ tree of order ${order} stays balanced while entries are deleted`, () => {
    const next = random(order + 50)
    const tree = new BPlusTree(order)
    let entries: [number, number][] = Array.from({ length: 900 }, (_, row) => [Math.floor(next() * 120), row])
    for (const [key, row] of entries) tree.insert(key, row)
    while (entries.length) {
      const [[key, row]] = entries.splice(Math.floor(next() * entries.length), 1)
      assert.equal(tree.delete(key, row), true)
      assert.equal(tree.delete(key, row), false, 'an entry can only be deleted once')
      if (next() < 0.1) {
        // Put some back, so splits and merges mix.
        const added: [number, number] = [Math.floor(next() * 120), 1000 + entries.length]
        if (!entries.some(([k, r]) => k === added[0] && r === added[1])) {
          tree.insert(...added)
          entries = [...entries, added]
        }
      }
      if (entries.length % 7 === 0) {
        assert.deepEqual(check(tree), entries.map(([k]) => k).sort((a, b) => a - b))
        assert.deepEqual(tree.find(key).sort(), entries.filter(([k]) => k === key).map(([, r]) => r).sort())
      }
    }
    assert.equal(tree.size, 0)
    assert.equal(tree.height, 1)
  })
}

test('B+ tree handles sorted input, text keys and early stops', () => {
  const tree = new BPlusTree(4)
  const words = Array.from({ length: 300 }, (_, i) => `k${String(i).padStart(3, '0')}`)
  words.forEach((w, i) => tree.insert(w, i))
  assert.deepEqual(check(tree), words)
  assert.deepEqual(tree.find('k123'), [123])
  assert.deepEqual(tree.find('nope'), [])
  let visited = 0
  tree.scan({}, () => ++visited < 5)
  assert.equal(visited, 5)
  tree.scanBack({ hi: 'k100' }, () => ++visited < 8)
  assert.equal(visited, 8)
  assert.deepEqual(new BPlusTree().find(1), [])
})
