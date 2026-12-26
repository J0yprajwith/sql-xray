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
