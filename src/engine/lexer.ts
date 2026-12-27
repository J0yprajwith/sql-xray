import { SqlError } from './ast.ts'

export interface Token {
  type: 'word' | 'quoted' | 'int' | 'real' | 'string' | 'op' | 'end'
  text: string
  pos: number
  end: number
}

const OPERATORS = ['!~~*', '!~~', '~~*', '~~', '!~*', '<=>', '<>', '!=', '<=', '>=', '==', '||', '::', '!~', '~*', '~', '=', '<', '>', '+', '-', '*', '/', '%', '(', ')', ',', '.', ';']
/** Characters that mean something in other places. */
const STRANGE: Record<string, string> = {
  '&': "& isn't supported. To combine two conditions, write AND.",
  '|': "| isn't supported. To combine two conditions, write OR. To join text, write ||.",
  '!': '! has to be followed by =, as in !=. To turn a condition around, write NOT.',
  '?': '? stands for a value a program fills in. Write the value itself here.',
  ':': 'A name after : stands for a value a program fills in. Write the value itself here.',
  '$': 'A number after $ stands for a value a program fills in. Write the value itself here.',
  '@': "Variables aren't supported. Write the value itself, or work it out in a subquery.",
  '{': 'Curly brackets mark a place a template fills in. Write the value itself here.',
}

/** Other ways to write an operator. */
const SAME: Record<string, string> = { '!=': '<>', '==': '=', '<=>': 'IS' }

export function tokenize(sql: string): Token[] {
  const tokens: Token[] = []
  let i = 0
  const push = (type: Token['type'], text: string, pos: number) => tokens.push({ type, text, pos, end: i })

  while (i < sql.length) {
    const c = sql[i]
    const start = i

    if (/\s/.test(c)) {
      i++
    } else if (sql.startsWith('--', i) || (c === '#' && (/\s/.test(sql[i + 1] ?? ' ') || /(^|\n)[ \t]*$/.test(sql.slice(0, i))))) {
      while (i < sql.length && sql[i] !== '\n') i++
    } else if (sql.startsWith('/*', i)) {
      const close = sql.indexOf('*/', i + 2)
      if (close < 0) throw new SqlError('This comment is never closed. Add */ at the end.', start)
      i = close + 2
    } else if (/[\p{L}_]/u.test(c)) {
      while (i < sql.length && /[\p{L}\p{M}\p{N}_]/u.test(sql[i])) i++
      push('word', sql.slice(start, i), start)
    } else if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(sql[i + 1] ?? ''))) {
      const match = /^(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?/.exec(sql.slice(i))![0]
      i += match.length
      if (/[\p{L}_]/u.test(sql[i] ?? '')) throw new SqlError(`"${match}${sql[i]}" isn't a valid number.`, start)
      push(/[.eE]/.test(match) ? 'real' : 'int', match, start)
    } else if ('‘’“”'.includes(c)) {
      // Word processors and some websites turn straight quotes into curly ones.
      const pair = '‘’'.includes(c) ? "‘’'" : '“”"'
      const close = [...sql.slice(i + 1)].findIndex((d) => pair.includes(d))
      if (close < 0) throw new SqlError('This text is never closed. Use straight quotes, as in \'Pune\'.', start)
      const inside = [...sql.slice(i + 1)].slice(0, close).join('')
      i += inside.length + 2
      push(pair.endsWith("'") ? 'string' : 'quoted', inside, start)
    } else if (c === "'" || c === '"' || c === '`' || c === '[') {
      // Names come in double quotes, or in MySQL's `backticks` and SQL Server's [brackets].
      const close = c === '[' ? ']' : c
      let text = ''
      i++
      for (;;) {
        if (i >= sql.length) throw new SqlError(c === "'" ? "This text is never closed. Add ' at the end. If there's a ' inside the text, write it twice: 'it''s'." : `This name is never closed. Add ${close} at the end.`, start)
        if (sql[i] === close) {
          if (sql[i + 1] !== close) break
          i++ // a doubled quote is an escaped quote
        }
        text += sql[i++]
      }
      i++
      push(c === "'" ? 'string' : 'quoted', text, start)
    } else {
      const op = OPERATORS.find((o) => sql.startsWith(o, i))
      if (!op) throw new SqlError(STRANGE[c] ?? `Unexpected character "${c}".`, start)
      i += op.length
      push('op', SAME[op] ?? op, start)
    }
  }
  tokens.push({ type: 'end', text: '', pos: sql.length, end: sql.length })
  return tokens
}
