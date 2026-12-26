import { inputs } from '../engine/plan.ts'
import type { Plan } from '../engine/plan.ts'

export interface Placed {
  /** Stays the same for "the same" operator from one stage to the next, so it can glide to its new place. */
  key: string
  plan: Plan
  col: number
  depth: number
  parent: Placed | null
  /** True for the second input of a join, which sits beside it like a rib. */
  rib: boolean
}

/**
 * Lays the plan out like a spine. The first input of every operator goes straight below it.
 * The second input of a join goes beside it, as far out as it needs to clear everything below.
 * Most plans end up two columns wide, which fits a phone.
 */
export function layout(root: Plan): { nodes: Placed[]; cols: number; depth: number } {
  const nodes: Placed[] = []
  const used = new Map<string, number>()

  /** Returns how far right this subtree reaches on each level, counted from its own top. */
  const place = (plan: Plan, col: number, depth: number, parent: Placed | null, rib: boolean): number[] => {
    const placed: Placed = { key: '', plan, col, depth, parent, rib }
    nodes.push(placed)
    const [first, second] = inputs(plan)
    const reach = [col, ...(first ? place(first, col, depth + 1, placed, false) : [])]
    if (second) {
      const at = Math.max(...reach.slice(0, levelsOf(second))) + 1
      place(second, at, depth, placed, true).forEach((r, i) => (reach[i] = Math.max(reach[i] ?? 0, r)))
    }
    // Named on the way up, so joins are numbered from the bottom.
    const name = 'alias' in plan ? `table ${plan.alias}` : plan.op
    const n = used.get(name) ?? 0
    used.set(name, n + 1)
    placed.key = `${name} ${n}`
    return reach
  }
  place(root, 0, 0, null, false)
  return { nodes, cols: Math.max(...nodes.map((n) => n.col)) + 1, depth: Math.max(...nodes.map((n) => n.depth)) + 1 }
}

function levelsOf(p: Plan): number {
  return 1 + Math.max(0, ...inputs(p).map(levelsOf))
}
