#!/usr/bin/env node
/**
 * generate-media-stubs.mjs — build the binary redirect resources from nothing.
 *
 *   node scripts/generate-media-stubs.mjs           write web_accessible_resources/
 *   node scripts/generate-media-stubs.mjs --check   exit 1 if a file differs
 *
 * A `$redirect=` rule that asks for a pixel or a clip needs a real file: a
 * request answered with an empty body "succeeds" on the network and then
 * fails to decode, which a player reports through the same `error` event a
 * blocked request raises. Five files cover what the vendored lists name:
 *
 *   1x1.gif         one transparent pixel
 *   2x2.png         transparent, 2x2
 *   32x32.png       transparent, 32x32
 *   noop-0.1s.mp3   four silent MPEG-1 Layer III frames (~0.104 s)
 *   noop-1s.mp4     the same frames, 38 of them (~0.993 s), as the one audio
 *                   track of an MP4
 *
 * Every byte is written out by this script — no encoder, no compressor, no
 * dependency (node:zlib is used for its CRC-32 alone; the PNG data is one
 * stored block) — so the output is the same on every machine and the committed
 * files can be compared against it (tests/redirect-resources.test.mjs runs
 * the comparison, and `--check` does the same from a shell).
 *
 * What is NOT established here: that a browser plays the two clips. The
 * structures below follow the formats' specifications and are checked box by
 * box and frame by frame in the tests, but nothing in this repository can
 * decode audio. The detector fixture (tests/fixtures/detectors/) has a probe
 * that plays both in a real page; that is the check that counts.
 *
 * The MP4 has no video track. Building one means hand-writing an H.264
 * bitstream that no tool here could verify, and a broken video track fails
 * the whole file, where an audio-only file plays in a <video> element.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';

const OUTPUT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../web_accessible_resources');

const u16be = (n) => Buffer.from([(n >>> 8) & 0xff, n & 0xff]);
const u16le = (n) => Buffer.from([n & 0xff, (n >>> 8) & 0xff]);
const u24be = (n) => Buffer.from([(n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff]);
const u32be = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n >>> 0); return b; };
const ascii = (s) => Buffer.from(s, 'latin1');
const zeros = (n) => Buffer.alloc(n);

// ---------------------------------------------------------------------------
// GIF: one transparent pixel
// ---------------------------------------------------------------------------

export function buildTransparentGif() {
  return Buffer.concat([
    ascii('GIF89a'),
    u16le(1), u16le(1),             // logical screen 1x1
    Buffer.from([0x80, 0x00, 0x00]), // global colour table of 2 entries; background 0; no aspect
    Buffer.from([0x00, 0x00, 0x00, 0xff, 0xff, 0xff]), // the two colours
    Buffer.from([0x21, 0xf9, 0x04, 0x01, 0x00, 0x00, 0x00, 0x00]), // graphic control: colour 0 is transparent
    Buffer.from([0x2c]), u16le(0), u16le(0), u16le(1), u16le(1), Buffer.from([0x00]), // image descriptor
    // LZW, minimum code size 2: clear (4), pixel 0, end (5) — 3-bit codes, LSB first.
    Buffer.from([0x02, 0x02, 0x44, 0x01, 0x00]),
    Buffer.from([0x3b]),             // trailer
  ]);
}

// ---------------------------------------------------------------------------
// PNG: fully transparent, any size
// ---------------------------------------------------------------------------

function pngChunk(type, data) {
  const body = Buffer.concat([ascii(type), data]);
  return Buffer.concat([u32be(data.length), body, u32be(zlib.crc32(body))]);
}

function adler32(data) {
  let a = 1;
  let b = 0;
  for (const byte of data) {
    a = (a + byte) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

/** A zlib stream holding `data` in one stored (uncompressed) deflate block. */
function zlibStored(data) {
  if (data.length > 0xffff) throw new Error('one stored block holds at most 65535 bytes');
  return Buffer.concat([
    Buffer.from([0x78, 0x01]),                      // deflate, 32K window, no preset dictionary
    Buffer.from([0x01]),                            // final block, stored
    u16le(data.length), u16le(~data.length & 0xffff),
    data,
    u32be(adler32(data)),
  ]);
}

/**
 * 1-bit greyscale with every pixel 0, and a tRNS chunk naming grey level 0 as
 * the transparent one: the smallest honest encoding of "nothing to see".
 */
export function buildTransparentPng(width, height) {
  const rowBytes = Math.ceil(width / 8);
  const raw = zeros(height * (1 + rowBytes)); // filter byte 0 + zero pixels, per row
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', Buffer.concat([u32be(width), u32be(height), Buffer.from([1, 0, 0, 0, 0])])),
    pngChunk('tRNS', u16be(0)),
    pngChunk('IDAT', zlibStored(raw)),
    pngChunk('IEND', zeros(0)),
  ]);
}

// ---------------------------------------------------------------------------
// MP3: silent MPEG-1 Layer III frames
// ---------------------------------------------------------------------------

export const MP3 = Object.freeze({
  sampleRate: 44100,
  bitrate: 32000,           // the lowest MPEG-1 Layer III rate
  samplesPerFrame: 1152,
  channels: 1,
  // floor(144 * bitrate / sampleRate), no padding bit
  frameBytes: Math.floor((144 * 32000) / 44100),
  // sync (11 bits) · MPEG-1 · Layer III · no CRC | 32 kbps · 44.1 kHz · no padding | mono
  header: Object.freeze([0xff, 0xfb, 0x10, 0xc0]),
});

/**
 * One silent frame: the header, then zeros. Zeroed side information says
 * "no main data, no spectral values" for both granules, which decodes to
 * digital silence.
 */
export function buildSilentMp3Frame() {
  const frame = zeros(MP3.frameBytes);
  Buffer.from(MP3.header).copy(frame, 0);
  return frame;
}

export function buildSilentMp3(frameCount) {
  return Buffer.concat(Array.from({ length: frameCount }, buildSilentMp3Frame));
}

// ---------------------------------------------------------------------------
// MP4: the same frames as the one (audio) track of an ISO base media file
// ---------------------------------------------------------------------------

const box = (type, ...payload) => {
  const body = Buffer.concat(payload);
  return Buffer.concat([u32be(8 + body.length), ascii(type), body]);
};
const fullBox = (type, version, flags, ...payload) => box(type, Buffer.from([version]), u24be(flags), ...payload);

const IDENTITY_MATRIX = Buffer.concat([
  u32be(0x00010000), u32be(0), u32be(0),
  u32be(0), u32be(0x00010000), u32be(0),
  u32be(0), u32be(0), u32be(0x40000000),
]);

/** MPEG-4 descriptor: tag, one-byte length (every descriptor here is short), body. */
function descriptor(tag, ...payload) {
  const body = Buffer.concat(payload);
  if (body.length > 0x7f) throw new Error('descriptor too long for a one-byte length');
  return Buffer.concat([Buffer.from([tag, body.length]), body]);
}

export function buildSilentMp4(frameCount) {
  const MOVIE_TIMESCALE = 1000;
  const mediaDuration = frameCount * MP3.samplesPerFrame;                       // in samples
  const movieDuration = Math.round((mediaDuration / MP3.sampleRate) * MOVIE_TIMESCALE);

  const ftyp = box('ftyp', ascii('isom'), u32be(0x200), ascii('isom'), ascii('iso2'), ascii('mp41'));

  const esds = fullBox('esds', 0, 0,
    descriptor(0x03,                              // ES_Descriptor
      u16be(1), Buffer.from([0x00]),              // ES_ID, no optional fields
      descriptor(0x04,                            // DecoderConfigDescriptor
        Buffer.from([0x6b]),                      // objectTypeIndication: MPEG-1 audio (ISO/IEC 11172-3)
        Buffer.from([0x15]),                      // streamType audio, upStream 0, reserved 1
        u24be(0),                                 // bufferSizeDB
        u32be(MP3.bitrate), u32be(MP3.bitrate)),  // maxBitrate, avgBitrate
      descriptor(0x06, Buffer.from([0x02]))));    // SLConfigDescriptor: MP4 predefined

  const sampleEntry = box('mp4a',
    zeros(6), u16be(1),                           // reserved, data_reference_index
    zeros(8),                                     // reserved (version 0 sound description)
    u16be(MP3.channels), u16be(16),               // channelcount, samplesize
    zeros(4),                                     // pre_defined, reserved
    u32be(MP3.sampleRate * 0x10000),              // samplerate, 16.16
    esds);

  // Sizes do not depend on the chunk offset, so build once with a placeholder
  // to learn where the media data will sit, then build again with the answer.
  const moovWith = (chunkOffset) => {
    const stbl = box('stbl',
      fullBox('stsd', 0, 0, u32be(1), sampleEntry),
      fullBox('stts', 0, 0, u32be(1), u32be(frameCount), u32be(MP3.samplesPerFrame)),
      fullBox('stsc', 0, 0, u32be(1), u32be(1), u32be(frameCount), u32be(1)),
      fullBox('stsz', 0, 0, u32be(MP3.frameBytes), u32be(frameCount)),
      fullBox('stco', 0, 0, u32be(1), u32be(chunkOffset)));
    const minf = box('minf',
      fullBox('smhd', 0, 0, u16be(0), u16be(0)),
      box('dinf', fullBox('dref', 0, 0, u32be(1), fullBox('url ', 0, 1))),
      stbl);
    const mdia = box('mdia',
      fullBox('mdhd', 0, 0, u32be(0), u32be(0), u32be(MP3.sampleRate), u32be(mediaDuration),
        u16be(0x55c4), u16be(0)),                 // language "und"
      fullBox('hdlr', 0, 0, u32be(0), ascii('soun'), zeros(12), zeros(1)),
      minf);
    const trak = box('trak',
      fullBox('tkhd', 0, 0x000007, u32be(0), u32be(0), u32be(1), u32be(0), u32be(movieDuration),
        zeros(8), u16be(0), u16be(0), u16be(0x0100), u16be(0), IDENTITY_MATRIX, u32be(0), u32be(0)),
      mdia);
    return box('moov',
      fullBox('mvhd', 0, 0, u32be(0), u32be(0), u32be(MOVIE_TIMESCALE), u32be(movieDuration),
        u32be(0x00010000), u16be(0x0100), zeros(10), IDENTITY_MATRIX, zeros(24), u32be(2)),
      trak);
  };

  const mediaOffset = ftyp.length + moovWith(0).length + 8; // + the mdat header
  return Buffer.concat([ftyp, moovWith(mediaOffset), box('mdat', buildSilentMp3(frameCount))]);
}

// ---------------------------------------------------------------------------
// The files
// ---------------------------------------------------------------------------

export const MP3_STUB_FRAMES = 4;   // 4 * 1152 / 44100 = 0.104 s
export const MP4_STUB_FRAMES = 38;  // 38 * 1152 / 44100 = 0.993 s

/** File name → bytes. */
export function buildMediaStubs() {
  return new Map([
    ['1x1.gif', buildTransparentGif()],
    ['2x2.png', buildTransparentPng(2, 2)],
    ['32x32.png', buildTransparentPng(32, 32)],
    ['noop-0.1s.mp3', buildSilentMp3(MP3_STUB_FRAMES)],
    ['noop-1s.mp4', buildSilentMp4(MP4_STUB_FRAMES)],
  ]);
}

function main(argv) {
  const check = argv.includes('--check');
  let stale = 0;
  for (const [name, bytes] of buildMediaStubs()) {
    const file = path.join(OUTPUT_DIR, name);
    if (check) {
      const same = fs.existsSync(file) && fs.readFileSync(file).equals(bytes);
      if (!same) stale++;
      console.log(`${same ? 'ok     ' : 'DIFFERS'} ${name} (${bytes.length} bytes)`);
      continue;
    }
    fs.mkdirSync(OUTPUT_DIR, { recursive: true });
    fs.writeFileSync(file, bytes);
    console.log(`wrote ${name} (${bytes.length} bytes)`);
  }
  if (stale > 0) {
    console.error(`${stale} file(s) differ from the generator — run: node scripts/generate-media-stubs.mjs`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2));
}
