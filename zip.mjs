import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { crc32, createDeflateRaw } from 'node:zlib';

// STORE keeps already-compressed project images and video cheap to deliver. Sizes
// and checksums go in data descriptors so files stream directly to the browser.
const flags = 0x0808;
const limit = 0xffffffff;
const empty = Buffer.alloc(0);

function zip64(values) {
  if (!values.length) return empty;
  const extra = Buffer.alloc(4 + 8 * values.length);
  extra.writeUInt16LE(1, 0);
  extra.writeUInt16LE(extra.length - 4, 2);
  values.forEach((n, i) => extra.writeBigUInt64LE(BigInt(n), 4 + 8 * i));
  return extra;
}

function localHeader(entry) {
  const extra = zip64(entry.large ? [entry.size, entry.compress?0:entry.size] : []);
  const h = Buffer.alloc(30);
  h.writeUInt32LE(0x04034b50);
  h.writeUInt16LE(entry.large ? 45 : 20, 4);
  h.writeUInt16LE(flags, 6);
  if(entry.compress) h.writeUInt16LE(8, 8);
  h.writeUInt16LE(entry.time, 10);
  h.writeUInt16LE(entry.date, 12);
  if (entry.large) { h.writeUInt32LE(limit, 18); h.writeUInt32LE(limit, 22); }
  h.writeUInt16LE(entry.name.length, 26);
  h.writeUInt16LE(extra.length, 28);
  return Buffer.concat([h, entry.name, extra]);
}

function descriptor(entry, checksum) {
  const d = Buffer.alloc(entry.large ? 24 : 16);
  d.writeUInt32LE(0x08074b50);
  d.writeUInt32LE(checksum, 4);
  if (entry.large) {
    d.writeBigUInt64LE(BigInt(entry.packed), 8);
    d.writeBigUInt64LE(BigInt(entry.size), 16);
  } else {
    d.writeUInt32LE(entry.packed, 8);
    d.writeUInt32LE(entry.size, 12);
  }
  return d;
}

function centralHeader(entry, checksum, offset) {
  const wideOffset = offset >= limit;
  const values = entry.large ? [entry.size, entry.packed] : [];
  if (wideOffset) values.push(offset);
  const extra = zip64(values);
  const h = Buffer.alloc(46);
  h.writeUInt32LE(0x02014b50);
  h.writeUInt16LE(45, 4);
  h.writeUInt16LE(entry.large || wideOffset ? 45 : 20, 6);
  h.writeUInt16LE(flags, 8);
  if(entry.compress) h.writeUInt16LE(8, 10);
  h.writeUInt16LE(entry.time, 12);
  h.writeUInt16LE(entry.date, 14);
  h.writeUInt32LE(checksum, 16);
  h.writeUInt32LE(entry.large ? limit : entry.packed, 20);
  h.writeUInt32LE(entry.large ? limit : entry.size, 24);
  h.writeUInt16LE(entry.name.length, 28);
  h.writeUInt16LE(extra.length, 30);
  h.writeUInt32LE(wideOffset ? limit : offset, 42);
  return Buffer.concat([h, entry.name, extra]);
}

function endRecords(count, start, length, wide) {
  const parts = [];
  if (wide) {
    const end64 = Buffer.alloc(56);
    end64.writeUInt32LE(0x06064b50);
    end64.writeBigUInt64LE(44n, 4);
    end64.writeUInt16LE(45, 12);
    end64.writeUInt16LE(45, 14);
    end64.writeBigUInt64LE(BigInt(count), 24);
    end64.writeBigUInt64LE(BigInt(count), 32);
    end64.writeBigUInt64LE(BigInt(length), 40);
    end64.writeBigUInt64LE(BigInt(start), 48);
    const locator = Buffer.alloc(20);
    locator.writeUInt32LE(0x07064b50);
    locator.writeBigUInt64LE(BigInt(start + length), 8);
    locator.writeUInt32LE(1, 16);
    parts.push(end64, locator);
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(Math.min(count, 0xffff), 8);
  end.writeUInt16LE(Math.min(count, 0xffff), 10);
  end.writeUInt32LE(Math.min(length, limit), 12);
  end.writeUInt32LE(Math.min(start, limit), 16);
  parts.push(end);
  return Buffer.concat(parts);
}

async function* archive(entries) {
  const central = [];
  let offset = 0;
  for (const entry of entries) {
    const start = offset;
    const header = localHeader(entry);
    yield header;
    let checksum = 0;
    let size = 0;
    // A live workspace can change after enumeration. Check the opened file,
    // including moved ancestors, and stream only from that same handle.
    const file = await open(entry.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const info = await file.stat();
      if (!info.isFile() || info.nlink !== 1 || info.dev !== entry.dev || info.ino !== entry.ino ||
          info.size !== entry.size || info.mtimeMs !== entry.mtimeMs || relative(entry.canonical, await realpath(entry.path))) {
        throw new Error('打包文件已变更或包含链接');
      }
      async function* contents() {
        for await (const chunk of file.createReadStream({autoClose:false})) {
          size += chunk.length;
          checksum = crc32(chunk, checksum);
          yield chunk;
        }
      }
      entry.packed=0;
      const data=entry.compress?Readable.from(contents()).compose(createDeflateRaw({level:3})):contents();
      for await (const chunk of data) {
        entry.packed+=chunk.length;
        yield chunk;
      }
      if ((await file.stat()).mtimeMs !== entry.mtimeMs) throw new Error('交付文件在打包过程中发生变化');
    } finally {
      await file.close();
    }
    if (size !== entry.size) throw new Error('交付文件在打包过程中发生变化');
    const d = descriptor(entry, checksum);
    yield d;
    central.push(centralHeader(entry, checksum, start));
    offset += header.length + entry.packed + d.length;
  }
  const centralStart = offset;
  for (const header of central) {
    yield header;
    offset += header.length;
  }
  const length = offset - centralStart;
  const wide = centralStart >= limit || length >= limit || entries.length >= 0xffff;
  yield endRecords(entries.length, centralStart, length, wide);
}

export async function streamZip(response, entries, {workspaceRoot,compress=false}={}) {
  const seen = new Set();
  const prepared = [];
  for (const entry of entries) {
    const name = entry.name;
    if (typeof name !== 'string' || name.split('/').some(p =>
      !p || p === '.' || p === '..' || /[\\\x00-\x1f<>:"|?*]|[. ]$|^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p))) {
      throw new Error('无效的打包文件路径');
    }
    const key = name.normalize('NFC').toLowerCase();
    const bytes = Buffer.from(name);
    if (seen.has(key) || bytes.length > 65535) throw new Error('打包文件名称重复或过长');
    seen.add(key);
    const info = await lstat(entry.path);
    if (!info.isFile() || info.nlink !== 1 || !Number.isSafeInteger(info.size)) throw new Error('不支持的打包文件');
    const stamp = info.mtime;
    const year = Math.max(1980, Math.min(2107, stamp.getFullYear()));
    const date = ((year - 1980) << 9) | ((stamp.getMonth() + 1) << 5) | stamp.getDate();
    const time = (stamp.getHours() << 11) | (stamp.getMinutes() << 5) | (stamp.getSeconds() >> 1);
    // Live file names must resolve exactly under the validated project root.
    // Snapshot blobs can have unrelated names and Windows short-path aliases.
    const canonical = workspaceRoot ? join(workspaceRoot,name) : await realpath(entry.path);
    prepared.push({ name: bytes, path: entry.path, canonical, size: info.size, compress, large: info.size >= (compress?0xf0000000:limit), date, time,
      dev:info.dev, ino:info.ino, mtimeMs:info.mtimeMs });
  }
  response.setHeader?.('Content-Type', 'application/zip');
  await pipeline(Readable.from(archive(prepared)), response);
}
