import type { Value } from './ast.ts'

type Key = Exclude<Value, null>

interface Leaf {
  leaf: true
  keys: Key[]
  rows: number[]
  next: Leaf | null
  prev: Leaf | null
}
interface Inner {
  leaf: false
  /** keys[i] is the smallest key reachable through children[i + 1]. */
  keys: Key[]
  children: Node[]
}
type Node = Leaf | Inner

export interface Range {
  lo?: Key
  hi?: Key
  loOpen?: boolean
  hiOpen?: boolean
}

/**
 * A B+ tree from column value to row number.
 *
 * All entries live in the leaves, which are chained together both ways, so a range scan is one walk
 * down the tree and then a stroll along the leaves. Duplicate keys are allowed. NULLs are never stored,
 * because no comparison can match them.
 */
export class BPlusTree {
  root: Node = { leaf: true, keys: [], rows: [], next: null, prev: null }
  size = 0
  height = 1
  order: number

  /** `order` is the most keys a node can hold before it splits. */
  constructor(order = 32) {
    if (order < 3) throw new Error('A B+ tree needs an order of at least 3')
    this.order = order
  }

  insert(key: Key, row: number) {
    const split = this.insertInto(this.root, key, row)
    if (split) {
      this.root = { leaf: false, keys: [split.key], children: [this.root, split.right] }
      this.height++
    }
    this.size++
  }

  private insertInto(node: Node, key: Key, row: number): { key: Key; right: Node } | null {
    if (node.leaf) {
      const at = upperBound(node.keys, key)
      node.keys.splice(at, 0, key)
      node.rows.splice(at, 0, row)
      if (node.keys.length <= this.order) return null
      const mid = node.keys.length >> 1
      const right: Leaf = { leaf: true, keys: node.keys.splice(mid), rows: node.rows.splice(mid), next: node.next, prev: node }
      if (node.next) node.next.prev = right
      node.next = right
      return { key: right.keys[0], right }
    }

    const at = upperBound(node.keys, key)
    const split = this.insertInto(node.children[at], key, row)
    if (!split) return null
    node.keys.splice(at, 0, split.key)
    node.children.splice(at + 1, 0, split.right)
    if (node.keys.length <= this.order) return null
    const mid = node.keys.length >> 1
    const right: Inner = { leaf: false, keys: node.keys.splice(mid + 1), children: node.children.splice(mid + 1) }
    return { key: node.keys.pop()!, right }
  }

  /**
   * Visit matching rows in key order. `visit` returns false to stop early.
   * Returns how many tree nodes were read on the way down.
   */
  scan(range: Range, visit: (row: number, key: Key) => boolean): number {
    let node = this.root
    let depth = 1
    while (!node.leaf) {
      // Duplicates of a separator can sit in the child to its left, so go left on a tie.
      node = node.children[range.lo === undefined ? 0 : lowerBound(node.keys, range.lo)]
      depth++
    }
    let leaf: Leaf | null = node
    let i = range.lo === undefined ? 0 : range.loOpen ? upperBound(leaf.keys, range.lo) : lowerBound(leaf.keys, range.lo)
    while (leaf) {
      for (; i < leaf.keys.length; i++) {
        const key = leaf.keys[i]
        if (range.loOpen && key === range.lo) continue // duplicates that spill into the next leaf
        if (range.hi !== undefined && (range.hiOpen ? key >= range.hi : key > range.hi)) return depth
        if (!visit(leaf.rows[i], key)) return depth
      }
      leaf = leaf.next
      i = 0
    }
    return depth
  }

  /** The same range, from the largest key down. */
  scanBack(range: Range, visit: (row: number, key: Key) => boolean): number {
    let node = this.root
    let depth = 1
    while (!node.leaf) {
      node = node.children[range.hi === undefined ? node.children.length - 1 : upperBound(node.keys, range.hi)]
      depth++
    }
    let leaf: Leaf | null = node
    let i = (range.hi === undefined ? leaf.keys.length : range.hiOpen ? lowerBound(leaf.keys, range.hi) : upperBound(leaf.keys, range.hi)) - 1
    while (leaf) {
      for (; i >= 0; i--) {
        const key = leaf.keys[i]
        if (range.hiOpen && key === range.hi) continue
        if (range.lo !== undefined && (range.loOpen ? key <= range.lo : key < range.lo)) return depth
        if (!visit(leaf.rows[i], key)) return depth
      }
      leaf = leaf.prev
      i = leaf ? leaf.keys.length - 1 : -1
    }
    return depth
  }

  /** Remove one entry. Returns false if it isn't there. */
  delete(key: Key, row: number): boolean {
    if (!this.deleteFrom(this.root, key, row)) return false
    if (!this.root.leaf && !this.root.keys.length) {
      this.root = this.root.children[0]
      this.height--
    }
    this.size--
    return true
  }

  private deleteFrom(node: Node, key: Key, row: number): boolean {
    if (node.leaf) {
      for (let i = lowerBound(node.keys, key); i < node.keys.length && node.keys[i] === key; i++) {
        if (node.rows[i] !== row) continue
        node.keys.splice(i, 1)
        node.rows.splice(i, 1)
        return true
      }
      return false
    }
    // Duplicates can be spread over several children, so try each one that might hold the key.
    for (let i = lowerBound(node.keys, key); i <= upperBound(node.keys, key); i++) {
      if (!this.deleteFrom(node.children[i], key, row)) continue
      if (node.children[i].keys.length < this.order >> 1) this.refill(node, i)
      return true
    }
    return false
  }

  /** A child has become less than half full. Borrow an entry from a neighbour, or merge with one that has none to spare. */
  private refill(parent: Inner, i: number) {
    const spare = (n: Node | undefined) => n && n.keys.length > this.order >> 1
    const [left, child, right] = [parent.children[i - 1], parent.children[i], parent.children[i + 1]]
    if (spare(left)) {
      if (left.leaf && child.leaf) {
        child.keys.unshift(left.keys.pop()!)
        child.rows.unshift(left.rows.pop()!)
        parent.keys[i - 1] = child.keys[0]
      } else if (!left.leaf && !child.leaf) {
        child.keys.unshift(parent.keys[i - 1])
        child.children.unshift(left.children.pop()!)
        parent.keys[i - 1] = left.keys.pop()!
      }
    } else if (spare(right)) {
      if (right.leaf && child.leaf) {
        child.keys.push(right.keys.shift()!)
        child.rows.push(right.rows.shift()!)
        parent.keys[i] = right.keys[0]
      } else if (!right.leaf && !child.leaf) {
        child.keys.push(parent.keys[i])
        child.children.push(right.children.shift()!)
        parent.keys[i] = right.keys.shift()!
      }
    } else {
      const at = left ? i - 1 : i // merge the children at `at` and `at + 1`
      const [into, from] = [parent.children[at], parent.children[at + 1]]
      if (into.leaf && from.leaf) {
        into.keys.push(...from.keys)
        into.rows.push(...from.rows)
        into.next = from.next
        if (from.next) from.next.prev = into
      } else if (!into.leaf && !from.leaf) {
        into.keys.push(parent.keys[at], ...from.keys)
        into.children.push(...from.children)
      }
      parent.keys.splice(at, 1)
      parent.children.splice(at + 1, 1)
    }
  }

  find(key: Key): number[] {
    const rows: number[] = []
    this.scan({ lo: key, hi: key }, (row) => (rows.push(row), true))
    return rows
  }
}

/** First position whose key is >= `key`. */
function lowerBound(keys: Key[], key: Key) {
  let lo = 0
  let hi = keys.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (keys[mid] < key) lo = mid + 1
    else hi = mid
  }
  return lo
}

/** First position whose key is > `key`. */
function upperBound(keys: Key[], key: Key) {
  let lo = 0
  let hi = keys.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (keys[mid] <= key) lo = mid + 1
    else hi = mid
  }
  return lo
}
