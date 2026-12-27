import type { DatabaseId } from './protocol.ts'

/** The query and its sample database go in the address, so a refresh keeps them and a link can be shared. */
const SITE = 'https://sql-xray.vercel.app/'

export function readLink(): { database: 'tiffin' | 'bank'; sql: string | null } {
  const parts = new URLSearchParams(location.hash.slice(1))
  return { database: parts.get('db') === 'bank' ? 'bank' : 'tiffin', sql: parts.get('sql') }
}

/** Null for a database of the reader's own, because the file isn't anywhere a link could find it. */
export function linkTo(database: DatabaseId, sql: string): string | null {
  if (database === 'own' || !sql.trim()) return null
  const hash = `#db=${database === 'bank' ? 'bank' : 'food'}&sql=${encodeURIComponent(sql)}`
  // Inside another page, such as a preview, the address isn't one to share.
  return (window.top === window && location.protocol.startsWith('http') ? location.href.split('#')[0] : SITE) + hash
}

export function rememberInAddress(database: DatabaseId, sql: string | null) {
  const link = sql === null ? null : linkTo(database, sql)
  try {
    history.replaceState(null, '', link ? link.slice(link.indexOf('#')) : location.pathname + location.search)
  } catch {
    // Some embedded pages can't change their address. Everything else still works.
  }
}

const MOST = 8
/** The reader's own latest queries, newest first. They're kept between visits for the samples only. */
export function readHistory(database: DatabaseId): string[] {
  if (database === 'own') return []
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(`queries:${database}`) ?? '[]')
    return Array.isArray(saved) ? saved.filter((q) => typeof q === 'string').slice(0, MOST) : []
  } catch {
    return []
  }
}
export function addToHistory(database: DatabaseId, list: string[], sql: string): string[] {
  const next = [sql, ...list.filter((q) => q !== sql)].slice(0, MOST)
  try {
    if (database !== 'own') localStorage.setItem(`queries:${database}`, JSON.stringify(next))
  } catch {
    // Not remembered between visits, then.
  }
  return next
}
