import { CsvError, readCsv } from './csv.ts'
import { Collector, OpenError } from './database.ts'
import type { Database } from './database.ts'
import { readScript } from './script.ts'
import { isSqlite, readSqlite } from './sqlite.ts'

export interface Upload {
  name: string
  bytes: Uint8Array
}

export const MAX_BYTES = 200 * 1024 * 1024

const starts = (bytes: Uint8Array, text: string, at = 0) => [...text].every((c, i) => bytes[at + i] === c.charCodeAt(0))
const base = (name: string) => name.replace(/^.*[\\/]/, '').replace(/\.gz$/i, '')
const withoutExtension = (name: string) => base(name).replace(/\.[^.]*$/, '')

function decode(bytes: Uint8Array): string {
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8'
  const text = new TextDecoder(encoding).decode(bytes)
  // Older Windows programs save text in an encoding where nearly every byte is a letter, so read it as that if UTF-8 fails.
  return encoding === 'utf-8' && text.includes('\ufffd') && !/_binary|INSERT/i.test(text.slice(0, 100_000)) ? new TextDecoder('windows-1252').decode(bytes) : text
}

/** Files that hold a database but can't be read here, with what to do instead. */
function refuse(bytes: Uint8Array, name: string) {
  if (starts(bytes, 'PGDMP')) throw new OpenError(`${name} is a Postgres backup in its own compressed format. Make a plain one with \`pg_dump --format=plain --file=mydb.sql mydb\`.`)
  if (starts(bytes, 'PK')) throw new OpenError(/\.xls[xm]$/i.test(name) ? `${name} is an Excel workbook. Save each sheet as CSV, then open the CSV files together.` : `${name} is a zip file. Unzip it first, then open what's inside.`)
  if (starts(bytes, 'TAPE') || /\.(bak|mdf)$/i.test(name)) throw new OpenError(`${name} is a SQL Server backup, which only SQL Server can read. In Management Studio, use Tasks, Generate Scripts, and choose "Schema and data".`)
  if (starts(bytes, 'Standard Jet DB', 4) || starts(bytes, 'Standard ACE DB', 4)) throw new OpenError(`${name} is an Access database. Export its tables as CSV, then open the CSV files together.`)
  if (/\.(frm|ibd|myd|myi)$/i.test(name)) throw new OpenError(`${name} is one of MySQL's own files. Export the database with \`mysqldump --result-file=mydb.sql mydb\`.`)
}

async function gunzip(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream('gzip'))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

/** Opens one database file, or any number of CSV files as the tables of one database. */
export async function openFiles(uploads: Upload[]): Promise<Database> {
  if (!uploads.length) throw new OpenError('No file was chosen.')
  const csv = new Collector()
  const csvTables: { name: string; table: ReturnType<typeof readCsv> }[] = []
  const databases: Database[] = []
  for (const { name, bytes: raw } of uploads) {
    if (!raw.length) throw new OpenError(`${name} is empty.`)
    let bytes = raw
    if (raw[0] === 0x1f && raw[1] === 0x8b) {
      try {
        bytes = await gunzip(raw)
      } catch {
        throw new OpenError(`${name} can't be unpacked, so it may be damaged.`)
      }
    }
    if (isSqlite(bytes)) databases.push(readSqlite(bytes).finish(base(name)))
    else {
      refuse(bytes, name)
      const text = decode(bytes)
      if (text.slice(0, 5000).includes('\0')) throw new OpenError(`${name} isn't a kind of file this page can read. It opens SQLite files, SQL exports and CSV files.`)
      if (/\.(csv|tsv|tab|txt)(\.gz)?$/i.test(name) && !/^\s*(CREATE|INSERT|COPY)\s/im.test(text.slice(0, 5000))) {
        try {
          csvTables.push({ name: withoutExtension(name), table: readCsv(text) })
        } catch (error) {
          throw error instanceof CsvError && uploads.length > 1 ? new CsvError(`${name}: ${error.message}`) : error
        }
      } else databases.push(readScript(text).finish(base(name)))
    }
  }
  if (databases.length > 1 || (databases.length && csvTables.length)) throw new OpenError('Open one database at a time. Several files at once only works for CSV files, which each become a table.')
  if (databases.length) return databases[0]
  for (const { name, table } of csvTables) {
    const raw = csv.table(name, table.columns.map((c) => ({ name: c.name, type: c.type === 'TEXT' ? 'text' : c.type === 'REAL' ? 'real' : 'int' })))
    const at = table.columns.map((_, i) => i)
    for (const row of table.rows) csv.row(raw, at, [...row])
    raw.total = table.total
    if (table.columns.some((c) => c.name === 'id')) csv.index(name, ['id'])
  }
  return csv.finish(csvTables.length === 1 ? base(uploads[0].name) : `${csvTables.length} CSV files`)
}
