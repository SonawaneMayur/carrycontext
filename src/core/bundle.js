// @ts-check
// A backup as one file: a .tar.gz made with Node's built-in zlib, no dependencies. Any tar tool can
// open it (`tar -xzf day.tar.gz`).
//
// Each file is gzipped as its own member and the members are concatenated, which gzip allows. That
// keeps memory at one file at a time while writing, and one corrupt file doesn't need reading the
// others twice. Only regular files are stored; symbolic links are never followed or kept. Names are
// "/"-separated and relative; reading refuses any that could land outside the folder they are
// extracted to.
//
// Nothing in here may import 'vscode'.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const BLOCK = 512;
const EXT = '.tar.gz';

/** @param {number} value @param {number} width */
const octal = (value, width) => `${value.toString(8).padStart(width - 1, '0')}\0`;

/** A tar header for a regular file. A name too long for it is stored by the caller as a GNU long-name entry. */
function header(name, size, mtimeSec, type = '0') {
  const h = Buffer.alloc(BLOCK);
  h.write(name.slice(0, 100), 0, 'utf8');
  h.write(octal(0o644, 8), 100);
  h.write(octal(0, 8), 108);
  h.write(octal(0, 8), 116);
  h.write(octal(size, 12), 124);
  h.write(octal(Math.max(0, Math.floor(mtimeSec)), 12), 136);
  h.write('        ', 148); // the checksum is counted as spaces
  h.write(type, 156);
  h.write('ustar\0', 257);
  h.write('00', 263);
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  return h;
}

const padding = (size) => Buffer.alloc((BLOCK - (size % BLOCK)) % BLOCK);

/**
 * Every regular file under `root/<part>` for each part, as {name, file}, names relative to `root`.
 * @param {string} root
 * @param {string[]} parts  files or folders directly inside root
 */
function listFiles(root, parts) {
  /** @type {{name: string, file: string}[]} */
  const out = [];
  const visit = (rel) => {
    const full = path.join(root, rel);
    let st;
    try {
      st = fs.lstatSync(full);
    } catch {
      return;
    }
    if (st.isDirectory()) {
      for (const e of fs.readdirSync(full).sort()) visit(`${rel}/${e}`);
    } else if (st.isFile()) {
      out.push({ name: rel, file: full });
    }
  };
  for (const p of parts) visit(p);
  return out;
}

/**
 * Write the files under `root/<part>` into `dest`, as a whole or not at all.
 * @param {string} dest  the .tar.gz to make
 * @param {string} root
 * @param {string[]} parts
 * @returns {{files: number, bytes: number}}
 */
function writeBundle(dest, root, parts) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.tmp-${process.pid}`;
  const fd = fs.openSync(tmp, 'w', 0o600);
  let files = 0;
  try {
    const put = (block) => fs.writeSync(fd, zlib.gzipSync(block, { level: 9 }));
    for (const { name, file } of listFiles(root, parts)) {
      let data;
      let mtime;
      try {
        data = fs.readFileSync(file);
        mtime = fs.statSync(file).mtimeMs / 1000;
      } catch {
        continue; // removed meanwhile
      }
      const long = Buffer.byteLength(name) > 100;
      if (long) {
        const nameBytes = Buffer.from(`${name}\0`);
        put(Buffer.concat([header('././@LongLink', nameBytes.length, 0, 'L'), nameBytes, padding(nameBytes.length)]));
      }
      put(Buffer.concat([header(name, data.length, mtime), data, padding(data.length)]));
      files++;
    }
    put(Buffer.alloc(BLOCK * 2));
  } catch (e) {
    fs.closeSync(fd);
    fs.rmSync(tmp, { force: true });
    throw e;
  }
  fs.closeSync(fd);
  fs.renameSync(tmp, dest);
  return { files, bytes: fs.statSync(dest).size };
}

/** Whether a bundled name stays inside the folder it is extracted to. */
const isSafeName = (name) =>
  Boolean(name) && !name.includes('\0') && !name.includes('\\') && !path.posix.isAbsolute(name) && !/^[A-Za-z]:/.test(name) && !name.split('/').some((s) => s === '..' || s === '');

/**
 * The regular files in a bundle.
 * @param {string} file
 * @param {{maxBytes?: number}} [opts]  most bytes the files may add up to (a bundle that unpacks to more fails)
 * @returns {{name: string, data: Buffer, mtime: number}[]}  mtime in seconds
 */
function readBundle(file, { maxBytes = 4 * 1024 ** 3 } = {}) {
  const tar = zlib.gunzipSync(fs.readFileSync(file), { maxOutputLength: maxBytes });
  /** @type {{name: string, data: Buffer, mtime: number}[]} */
  const out = [];
  let pos = 0;
  let longName = '';
  while (pos + BLOCK <= tar.length) {
    const h = tar.subarray(pos, pos + BLOCK);
    if (h.every((b) => b === 0)) break;
    const cstr = (from, to) => h.toString('utf8', from, to).split('\0')[0];
    const size = parseInt(cstr(124, 136).trim() || '0', 8);
    const type = String.fromCharCode(h[156] || 0x30);
    const prefix = cstr(345, 500);
    if (!Number.isFinite(size) || size < 0 || pos + BLOCK + size > tar.length) throw new Error(`${path.basename(file)} is cut short or damaged.`);
    const data = tar.subarray(pos + BLOCK, pos + BLOCK + size);
    pos += BLOCK + Math.ceil(size / BLOCK) * BLOCK;
    if (type === 'L') {
      longName = data.toString('utf8').split('\0')[0];
    } else if (type === '0') {
      const name = longName || (prefix ? `${prefix}/${cstr(0, 100)}` : cstr(0, 100));
      longName = '';
      if (!isSafeName(name)) throw new Error(`${path.basename(file)} holds a file name that isn't safe to extract: ${name}`);
      out.push({ name, data: Buffer.from(data), mtime: parseInt(cstr(136, 148).trim() || '0', 8) });
    }
  }
  return out;
}

/**
 * Extract a bundle into `dest` (which must be new or empty), giving each file the modification time it had.
 * @returns {number} files written
 */
function extractBundle(file, dest) {
  const entries = readBundle(file);
  for (const { name, data, mtime } of entries) {
    const target = path.join(dest, ...name.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, data);
    if (mtime > 0) fs.utimesSync(target, mtime, mtime);
  }
  return entries.length;
}

module.exports = { EXT, writeBundle, readBundle, extractBundle, isSafeName };
