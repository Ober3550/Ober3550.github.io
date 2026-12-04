// PNG decode and encode for the export's own formats (8-bit greyscale,
// 16-bit greyscale, 8-bit palette), exactly: the browser's image decoders
// turn 16-bit heights into 8 bits and palette indices into colours.

const SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];

async function inflate(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function deflate(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(parts) {
  let c = 0xffffffff;
  for (const p of parts) for (let i = 0; i < p.length; i++) c = CRC_TABLE[(c ^ p[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * Decodes a PNG into { width, height, depth, colorType, data, palette, alpha, text }.
 * `data` is a Uint16Array for 16-bit images, else a Uint8Array (grey
 * values or palette indices), one entry per pixel, rows top to bottom.
 */
export async function decodePng(buffer) {
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < 8; i++) if (bytes[i] !== SIGNATURE[i]) throw new Error('not a PNG');
  const view = new DataView(buffer);
  let pos = 8;
  let width = 0, height = 0, depth = 0, colorType = 0;
  let palette = null, alpha = null;
  const idat = [];
  const text = {};
  while (pos < bytes.length) {
    const len = view.getUint32(pos);
    const type = String.fromCharCode(...bytes.subarray(pos + 4, pos + 8));
    const body = bytes.subarray(pos + 8, pos + 8 + len);
    pos += 12 + len;
    if (type === 'IHDR') {
      const hv = new DataView(body.buffer, body.byteOffset, body.byteLength);
      width = hv.getUint32(0);
      height = hv.getUint32(4);
      depth = body[8];
      colorType = body[9];
      if (body[12] !== 0) throw new Error('interlaced PNGs are not supported');
    } else if (type === 'PLTE') {
      palette = body.slice();
    } else if (type === 'tRNS') {
      alpha = body.slice();
    } else if (type === 'tEXt') {
      const z = body.indexOf(0);
      text[new TextDecoder('latin1').decode(body.subarray(0, z))] = new TextDecoder('latin1').decode(body.subarray(z + 1));
    } else if (type === 'IDAT') {
      idat.push(body);
    } else if (type === 'IEND') {
      break;
    }
  }
  if (colorType !== 0 && colorType !== 3) throw new Error(`colour type ${colorType} is not an export format`);
  const total = idat.reduce((n, b) => n + b.length, 0);
  const z = new Uint8Array(total);
  let o = 0;
  for (const b of idat) { z.set(b, o); o += b.length; }
  const raw = await inflate(z);
  const bpp = depth === 16 ? 2 : 1;
  const row = width * bpp;
  const out = new Uint8Array(row * height);
  let prev = new Uint8Array(row);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (row + 1)];
    const src = raw.subarray(y * (row + 1) + 1, (y + 1) * (row + 1));
    const cur = out.subarray(y * row, (y + 1) * row);
    for (let x = 0; x < row; x++) {
      const a = x >= bpp ? cur[x - bpp] : 0;
      const b = prev[x];
      const c = x >= bpp ? prev[x - bpp] : 0;
      let pred = 0;
      switch (f) {
        case 0: pred = 0; break;
        case 1: pred = a; break;
        case 2: pred = b; break;
        case 3: pred = (a + b) >> 1; break;
        case 4: {
          const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
          pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
          break;
        }
        default: throw new Error(`bad filter ${f}`);
      }
      cur[x] = (src[x] + pred) & 255;
    }
    prev = cur;
  }
  let data = out;
  if (depth === 16) {
    data = new Uint16Array(width * height);
    for (let i = 0; i < data.length; i++) data[i] = (out[2 * i] << 8) | out[2 * i + 1];
  }
  return { width, height, depth, colorType, data, palette, alpha, text };
}

function chunk(type, body) {
  const out = new Uint8Array(12 + body.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, body.length);
  const t = new TextEncoder().encode(type);
  out.set(t, 4);
  out.set(body, 8);
  v.setUint32(8 + body.length, crc32([t, body]));
  return out;
}

/**
 * Encodes { width, height, depth (8 | 16), colorType (0 | 3), data,
 * palette?, alpha?, comment? } as PNG bytes (Paeth-filtered greyscale,
 * unfiltered palette, as the exporter writes them).
 */
export async function encodePng(img) {
  const { width, height, depth, colorType } = img;
  const bpp = depth === 16 ? 2 : 1;
  const row = width * bpp;
  const px = new Uint8Array(row * height);
  if (depth === 16) {
    for (let i = 0; i < width * height; i++) { px[2 * i] = img.data[i] >> 8; px[2 * i + 1] = img.data[i] & 255; }
  } else {
    px.set(img.data);
  }
  const filter = colorType === 3 ? 0 : 4;
  const raw = new Uint8Array((row + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (row + 1)] = filter;
    for (let x = 0; x < row; x++) {
      const i = y * row + x;
      let pred = 0;
      if (filter === 4) {
        const a = x >= bpp ? px[i - bpp] : 0;
        const b = y > 0 ? px[i - row] : 0;
        const c = x >= bpp && y > 0 ? px[i - row - bpp] : 0;
        const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      raw[y * (row + 1) + 1 + x] = (px[i] - pred) & 255;
    }
  }
  const ihdr = new Uint8Array(13);
  const v = new DataView(ihdr.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  ihdr[8] = depth;
  ihdr[9] = colorType;
  const parts = [new Uint8Array(SIGNATURE), chunk('IHDR', ihdr)];
  if (img.comment) parts.push(chunk('tEXt', new TextEncoder().encode(`Comment\0${img.comment}`)));
  if (img.palette) parts.push(chunk('PLTE', img.palette));
  if (img.alpha) parts.push(chunk('tRNS', img.alpha));
  parts.push(chunk('IDAT', await deflate(raw)));
  parts.push(chunk('IEND', new Uint8Array(0)));
  return new Blob(parts, { type: 'image/png' });
}
