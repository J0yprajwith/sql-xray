/** Words that can't be a name unless they're in quotes. */
export const RESERVED = new Set(
  `select from where group having order limit offset join inner left right full cross outer on as and or not in is null
   like between case when then else end distinct by asc desc union intersect except using natural with exists values set returning window filter over`.split(/\s+/),
)

const WORD = /^[\p{L}_][\p{L}\p{M}\p{N}_]*$/u

/**
 * The name a table or column goes by in here. Names that work without quotes only lose their capitals.
 * Anything else, such as `Order Details`, gets underscores: `order_details`.
 */
export function plainName(raw: string, fallback = 'unnamed'): string {
  const name = raw.trim().toLowerCase()
  if (WORD.test(name)) return name
  const plain = name.replace(/[^\p{L}\p{M}\p{N}]+/gu, '_').replace(/^_+|_+$/g, '')
  return !plain ? fallback : WORD.test(plain) ? plain : `_${plain}`
}

/** The way to write a name in a query. */
export const written = (name: string) => (RESERVED.has(name) ? `"${name}"` : name)

/** The option that is most likely meant: one with nearly the same spelling, or one that starts with what was typed. */
export function closest(wrong: string, options: readonly string[]): string | null {
  const typed = wrong.toLowerCase()
  const longer = wrong.length > 2 && options.find((o) => o.toLowerCase().startsWith(typed))
  if (longer) return longer
  const best = options.map((o) => [o, editDistance(typed, o.toLowerCase())] as const).sort((a, b) => a[1] - b[1])[0]
  return best && best[1] <= Math.max(1, Math.floor(wrong.length / 3)) ? best[0] : null
}

/** How many letters have to be added, removed, changed or swapped with their neighbour. */
function editDistance(a: string, b: string) {
  let before: number[] = []
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const row = [i]
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) row[j] = Math.min(row[j], before[j - 2] + 1)
    }
    ;[before, prev] = [prev, row]
  }
  return prev[b.length]
}
