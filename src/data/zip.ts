import { OpenError } from './database.ts'

export interface Entry {
  name: string
  read: () => Promise<Uint8Array>
}

/** Unpacked files stop growing here, so a small file can't turn into one that fills the memory. */
const MOST = 600 * 1024 * 1024

/** The files inside a .zip, which is also what an Excel workbook is. The list is at the end of the file. */
export function unzip(bytes: Uint8Array, name: string): Entry[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const damaged = () => new OpenError(`${name} is damaged or was not copied completely.`)
  let end = bytes.length - 22
  while (end >= 0 && end > bytes.length - 66_000 && view.getUint32(end, true) !== 0x06054b50) end--
  if (end < 0 || view.getUint32(end, true) !== 0x06054b50) throw damaged()
  const entries: Entry[] = []
  let total = 0
  let at = view.getUint32(end + 16, true)
  for (let n = view.getUint16(end + 10, true); n > 0; n--) {
    if (at + 46 > bytes.length || view.getUint32(at, true) !== 0x02014b50) throw damaged()
    const [flags, method, packed, size] = [view.getUint16(at + 8, true), view.getUint16(at + 10, true), view.getUint32(at + 20, true), view.getUint32(at + 24, true)]
    const [nameLength, extra, comment, local] = [view.getUint16(at + 28, true), view.getUint16(at + 30, true), view.getUint16(at + 32, true), view.getUint32(at + 42, true)]
    const entry = new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + nameLength))
    at += 46 + nameLength + extra + comment
    if (entry.endsWith('/')) continue
    total += size
    entries.push({
      name: entry,
      read: async () => {
        if (flags & 1) throw new OpenError(`${name} has a password. Save a copy without one, then open that.`)
        if (total > MOST) throw new OpenError(`${name} is too big once it's unpacked.`)
        if (local + 30 > bytes.length || view.getUint32(local, true) !== 0x04034b50) throw damaged()
        const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true)
        const data = bytes.subarray(start, start + packed)
        if (method === 0) return data
        if (method !== 8) throw new OpenError(`${name} is packed in a way that can't be read here. Make a normal zip, or unpack it first.`)
        try {
          const stream = new Blob([data as BlobPart]).stream().pipeThrough(new DecompressionStream('deflate-raw'))
          return new Uint8Array(await new Response(stream).arrayBuffer())
        } catch {
          throw damaged()
        }
      },
    })
  }
  return entries
}
