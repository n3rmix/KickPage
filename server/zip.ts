/** Minimal ZIP writer (deflate, UTF-8 names), enough for a config backup without a dependency. */
import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib';

export interface ZipEntry {
  name: string;
  data: Buffer;
  date?: Date;
}

function dosDateTime(date: Date): { time: number; day: number } {
  const year = Math.max(1980, date.getFullYear());
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1),
    day: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  };
}

export function createZip(entries: ZipEntry[]): Buffer {
  const chunks: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const packed = deflateRawSync(entry.data);
    const deflated = packed.length < entry.data.length;
    const body = deflated ? packed : entry.data;
    const { time, day } = dosDateTime(entry.date ?? new Date());
    const crc = crc32(entry.data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(deflated ? 8 : 0, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(day, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    chunks.push(local, name, body);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x031e, 4); // made by: Unix, spec 3.0
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(deflated ? 8 : 0, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(day, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38); // regular file, rw-r--r--
    central.writeUInt32LE(offset, 42);
    directory.push(central, name);

    offset += local.length + name.length + body.length;
  }

  const directorySize = directory.reduce((sum, part) => sum + part.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directorySize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, ...directory, end]);
}

export class ZipError extends Error {}

export interface ZipLimits {
  maxEntries: number;
  /** Largest single file once unpacked. */
  maxFileBytes: number;
  /** Largest total once unpacked (guards against zip bombs). */
  maxTotalBytes: number;
}

/**
 * Reads a ZIP held in memory. Handles stored and deflated files, rejects encryption, ZIP64 and multi-disk
 * archives, and never inflates past the declared (and limited) size. Directories are skipped.
 */
export function readZip(zip: Buffer, limits: ZipLimits): ZipEntry[] {
  const fail = (message: string): never => {
    throw new ZipError(message);
  };
  let end = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 0xffff); i--) {
    if (zip.readUInt32LE(i) === 0x06054b50) {
      end = i;
      break;
    }
  }
  if (end < 0) return fail('This is not a zip file.');
  const count = zip.readUInt16LE(end + 10);
  const directorySize = zip.readUInt32LE(end + 12);
  const directoryStart = zip.readUInt32LE(end + 16);
  if (zip.readUInt16LE(end + 4) !== 0 || zip.readUInt16LE(end + 6) !== 0) return fail('Zip files split over several parts are not supported.');
  if (count === 0xffff || directorySize === 0xffffffff || directoryStart === 0xffffffff) return fail('Zip64 archives are not supported.');
  if (count > limits.maxEntries) return fail(`The zip has too many files (more than ${limits.maxEntries}).`);
  if (directoryStart + directorySize > end) return fail('The zip file is damaged.');

  const entries: ZipEntry[] = [];
  let total = 0;
  let at = directoryStart;
  for (let n = 0; n < count; n++) {
    if (at + 46 > zip.length || zip.readUInt32LE(at) !== 0x02014b50) return fail('The zip file is damaged.');
    const flags = zip.readUInt16LE(at + 8);
    const method = zip.readUInt16LE(at + 10);
    const crc = zip.readUInt32LE(at + 16);
    const packedSize = zip.readUInt32LE(at + 20);
    const size = zip.readUInt32LE(at + 24);
    const nameLength = zip.readUInt16LE(at + 28);
    const extraLength = zip.readUInt16LE(at + 30);
    const commentLength = zip.readUInt16LE(at + 32);
    const localOffset = zip.readUInt32LE(at + 42);
    const name = zip.subarray(at + 46, at + 46 + nameLength).toString('utf8');
    at += 46 + nameLength + extraLength + commentLength;

    if (name.endsWith('/')) continue;
    if (flags & 1) return fail('Password-protected zips are not supported.');
    if (method !== 0 && method !== 8) return fail(`"${name}" uses an unsupported compression method.`);
    if (size > limits.maxFileBytes) return fail(`"${name}" is too large.`);
    total += size;
    if (total > limits.maxTotalBytes) return fail('The zip is too large once unpacked.');

    if (localOffset + 30 > zip.length || zip.readUInt32LE(localOffset) !== 0x04034b50) return fail('The zip file is damaged.');
    const start = localOffset + 30 + zip.readUInt16LE(localOffset + 26) + zip.readUInt16LE(localOffset + 28);
    if (start + packedSize > zip.length) return fail('The zip file is damaged.');
    const packed = zip.subarray(start, start + packedSize);
    let data: Buffer;
    try {
      data = method === 0 ? Buffer.from(packed) : inflateRawSync(packed, { maxOutputLength: Math.max(size, 1) });
    } catch {
      return fail(`"${name}" is damaged.`);
    }
    if (data.length !== size || crc32(data) !== crc) return fail(`"${name}" is damaged.`);
    entries.push({ name, data });
  }
  return entries;
}
