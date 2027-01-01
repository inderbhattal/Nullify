/**
 * The redirect-resource library: the table, the folder, and what each file
 * does when a page loads it.
 *
 * `$redirect=<token>` answers a request with a local stand-in. Three things
 * have to agree for that to work, and each is checked here against the other
 * two: the table of names (`src/shared/redirect-resources.js`), the files
 * (`web_accessible_resources/`), and the tokens the vendored lists actually
 * write. The scripts are then run in a `node:vm` sandbox against the checks
 * pages make of the real libraries.
 *
 * What is not covered here, and cannot be: that Chrome serves these files
 * through a DNR redirect, and that it plays the two clips. See the README in
 * the folder.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

import {
  REDIRECT_NONE,
  REDIRECT_RESOURCES,
  REDIRECT_RESOURCE_DIR,
  parseRedirectValue,
  redirectFileForType,
  redirectResourceFiles,
  redirectResourcePath,
  resolveRedirectResource,
} from '../src/shared/redirect-resources.js';
import {
  MP3,
  MP3_STUB_FRAMES,
  MP4_STUB_FRAMES,
  buildMediaStubs,
} from '../scripts/generate-media-stubs.mjs';
import { splitPatternAndOptions } from '../scripts/build-rules.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIR = path.join(ROOT, REDIRECT_RESOURCE_DIR);
const LISTS_DIR = path.join(ROOT, 'scripts', 'filter-lists');

const readBytes = (file) => fs.readFileSync(path.join(DIR, file));
const readText = (file) => fs.readFileSync(path.join(DIR, file), 'utf8');

// chrome.declarativeNetRequest.ResourceType
const DNR_TYPES = new Set([
  'main_frame', 'sub_frame', 'stylesheet', 'script', 'image', 'font', 'object',
  'xmlhttprequest', 'ping', 'csp_report', 'media', 'websocket', 'webtransport',
  'webbundle', 'other',
]);

// ---------------------------------------------------------------------------
// The table
// ---------------------------------------------------------------------------

test('every row names a file that exists, and the folder holds nothing the table does not name', () => {
  const files = redirectResourceFiles();
  assert.ok(files.length >= 25, `the table lists ${files.length} files`);
  for (const file of files) {
    assert.ok(fs.statSync(path.join(DIR, file)).isFile(), `${file} is missing from ${REDIRECT_RESOURCE_DIR}/`);
  }
  // README.md documents the folder; it is not a resource and not web-accessible.
  const onDisk = fs.readdirSync(DIR).filter((name) => name !== 'README.md').sort();
  assert.deepEqual(onDisk, files, 'a file here that the table does not name can never be served');
});

test('every name and alias resolves to exactly one file', () => {
  const seen = new Map();
  for (const [name, row] of Object.entries(REDIRECT_RESOURCES)) {
    for (const token of [name, ...row.aliases]) {
      assert.equal(seen.has(token), false, `${token} is claimed by ${seen.get(token)} and ${name}`);
      seen.set(token, name);
      const resolved = resolveRedirectResource(token);
      assert.equal(resolved?.name, name, `${token} must resolve to ${name}`);
      assert.equal(resolved.mime, row.mime);
    }
  }
  assert.equal(resolveRedirectResource('no-such-resource.js'), null);
  assert.equal(resolveRedirectResource(''), null);
  assert.equal(resolveRedirectResource(REDIRECT_NONE), null, '`none` is not a file; the compiler handles it');
  assert.equal(resolveRedirectResource('toString'), null, 'object-prototype names are not resources');
});

test('a resource never stands in for a navigation, and only for request types DNR knows', () => {
  for (const [name, row] of Object.entries(REDIRECT_RESOURCES)) {
    assert.ok(row.types.length > 0, `${name} must name the types it answers`);
    for (const type of row.types) {
      assert.ok(DNR_TYPES.has(type), `${name}: ${type} is not a DNR resource type`);
      assert.notEqual(type, 'main_frame', `${name} must never answer a navigation`);
    }
    assert.match(row.mime, /^[a-z]+\/[a-z0-9.+-]+$/, `${name}: mime`);
    for (const [type, file] of Object.entries(row.byType ?? {})) {
      assert.ok(DNR_TYPES.has(type) && type !== 'main_frame', `${name}.byType: ${type}`);
      assert.ok(REDIRECT_RESOURCES[file], `${name}.byType.${type} names ${file}, which is not a row`);
    }
  }
});

test('`empty` is served as the right kind of nothing for each request type', () => {
  const empty = resolveRedirectResource('empty');
  assert.equal(redirectFileForType(empty, 'script'), 'noop.js');
  assert.equal(redirectFileForType(empty, 'stylesheet'), 'noop.css');
  assert.equal(redirectFileForType(empty, 'sub_frame'), 'noop.html');
  assert.equal(redirectFileForType(empty, 'image'), 'empty');
  assert.equal(readBytes('empty').length, 0);

  const noopjs = resolveRedirectResource('noopjs');
  for (const type of ['script', 'image', 'xmlhttprequest']) {
    assert.equal(redirectFileForType(noopjs, type), 'noop.js', 'every other resource is one file');
  }
  assert.equal(redirectResourcePath('noop.js'), '/web_accessible_resources/noop.js');
});

test('parseRedirectValue separates the token from uBO\'s `:N` rank', () => {
  assert.deepEqual(parseRedirectValue('noopjs'), { token: 'noopjs', priority: 0 });
  assert.deepEqual(parseRedirectValue('noopjs:10'), { token: 'noopjs', priority: 10 });
  assert.deepEqual(parseRedirectValue('nooptext:-1'), { token: 'nooptext', priority: -1 });
  assert.deepEqual(parseRedirectValue('none:5'), { token: 'none', priority: 5 });
  assert.deepEqual(parseRedirectValue('fuckadblock.js-3.2.0:5'), { token: 'fuckadblock.js-3.2.0', priority: 5 });
  assert.deepEqual(parseRedirectValue('fuckadblock.js-3.2.0'), { token: 'fuckadblock.js-3.2.0', priority: 0 },
    'a version in the name is not a rank');
  assert.deepEqual(parseRedirectValue('google-analytics.com/analytics.js:5'),
    { token: 'google-analytics.com/analytics.js', priority: 5 });
  assert.deepEqual(parseRedirectValue('%noopjs'), { token: 'noopjs', priority: 0 });
  assert.deepEqual(parseRedirectValue(''), { token: '', priority: 0 });
  assert.deepEqual(parseRedirectValue(undefined), { token: '', priority: 0 });
});

// ---------------------------------------------------------------------------
// The vendored lists
// ---------------------------------------------------------------------------

/** Every `$redirect=` / `$redirect-rule=` value in the snapshots, with its line. */
function redirectTokensInSnapshots() {
  const found = [];
  for (const name of fs.readdirSync(LISTS_DIR).filter((n) => n.endsWith('.txt')).sort()) {
    for (const raw of fs.readFileSync(path.join(LISTS_DIR, name), 'utf8').split('\n')) {
      const line = raw.trim();
      if (!line || line.startsWith('!') || line.startsWith('[')) continue;
      if (/##|#@#|#\?#/.test(line)) continue;
      const [, options] = splitPatternAndOptions(line.startsWith('@@') ? line.slice(2) : line);
      for (const option of options.split(',')) {
        const match = /^redirect(?:-rule)?=(.*)$/.exec(option.trim());
        if (match) found.push({ list: name, line, value: match[1] });
      }
    }
  }
  return found;
}

test('every resource the vendored lists name is in the table', () => {
  const found = redirectTokensInSnapshots();
  assert.ok(found.length > 1000, `expected the snapshots to carry redirect filters, saw ${found.length}`);

  const unknown = new Map();
  const used = new Set();
  for (const { list, line, value } of found) {
    const { token } = parseRedirectValue(value);
    if (token === REDIRECT_NONE) continue;
    const resource = resolveRedirectResource(token);
    if (resource) used.add(resource.name);
    else unknown.set(token, `${list}: ${line.slice(0, 120)}`);
  }
  assert.deepEqual([...unknown], [], 'a list names a resource this project does not have');

  // …and the other direction: a file no list names is exposure for nothing.
  // `noop.css` and `noop.html` are also what `empty` resolves to by type.
  const unused = redirectResourceFiles().filter((file) => !used.has(file));
  assert.deepEqual(unused, [], 'the table carries a resource no vendored list names');
});

// ---------------------------------------------------------------------------
// The binary files
// ---------------------------------------------------------------------------

test('the committed binaries are exactly what the generator writes', () => {
  const stubs = buildMediaStubs();
  assert.deepEqual([...stubs.keys()].sort(), ['1x1.gif', '2x2.png', '32x32.png', 'noop-0.1s.mp3', 'noop-1s.mp4']);
  for (const [name, bytes] of stubs) {
    assert.ok(readBytes(name).equals(bytes), `${name} differs — run: node scripts/generate-media-stubs.mjs`);
  }
  // Deterministic: a second build is byte-identical.
  for (const [name, bytes] of buildMediaStubs()) {
    assert.ok(stubs.get(name).equals(bytes), `${name} is not reproducible`);
  }
});

test('1x1.gif is a one-pixel GIF whose only colour is transparent', () => {
  const gif = readBytes('1x1.gif');
  assert.equal(gif.subarray(0, 6).toString('latin1'), 'GIF89a');
  assert.equal(gif.readUInt16LE(6), 1, 'width');
  assert.equal(gif.readUInt16LE(8), 1, 'height');
  assert.equal(gif[10] & 0x80, 0x80, 'global colour table present');
  // Graphic control extension with the transparency flag, colour index 0.
  const gce = gif.indexOf(Buffer.from([0x21, 0xf9, 0x04]));
  assert.notEqual(gce, -1);
  assert.equal(gif[gce + 3] & 0x01, 0x01, 'transparent-colour flag');
  assert.equal(gif[gce + 6], 0, 'transparent colour index');
  // LZW data: clear, pixel 0, end.
  const image = gif.indexOf(Buffer.from([0x2c]), gce);
  assert.deepEqual([...gif.subarray(image + 10, image + 15)], [0x02, 0x02, 0x44, 0x01, 0x00]);
  assert.equal(gif[gif.length - 1], 0x3b, 'trailer');
});

/** Split a PNG into chunks, verifying each CRC on the way. */
function pngChunks(png) {
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 'PNG signature');
  const chunks = [];
  let offset = 8;
  while (offset < png.length) {
    const length = png.readUInt32BE(offset);
    const type = png.subarray(offset + 4, offset + 8).toString('latin1');
    const data = png.subarray(offset + 8, offset + 8 + length);
    const crc = png.readUInt32BE(offset + 8 + length);
    assert.equal(zlib.crc32(png.subarray(offset + 4, offset + 8 + length)), crc, `${type}: CRC`);
    chunks.push({ type, data });
    offset += 12 + length;
  }
  assert.equal(offset, png.length, 'no trailing bytes');
  return chunks;
}

for (const [file, width, height] of [['2x2.png', 2, 2], ['32x32.png', 32, 32]]) {
  test(`${file} decodes to a fully transparent ${width}x${height} image`, () => {
    const chunks = pngChunks(readBytes(file));
    assert.deepEqual(chunks.map((c) => c.type), ['IHDR', 'tRNS', 'IDAT', 'IEND']);
    const [ihdr, trns, idat] = chunks;
    assert.equal(ihdr.data.readUInt32BE(0), width);
    assert.equal(ihdr.data.readUInt32BE(4), height);
    assert.deepEqual([...ihdr.data.subarray(8)], [1, 0, 0, 0, 0], '1-bit greyscale, no interlace');
    assert.equal(trns.data.readUInt16BE(0), 0, 'grey level 0 is the transparent one');

    // zlib itself inflates the stream this project wrote without zlib.
    const raw = zlib.inflateSync(idat.data);
    const rowBytes = Math.ceil(width / 8);
    assert.equal(raw.length, height * (1 + rowBytes), 'one filter byte and the packed pixels per row');
    assert.ok(raw.every((byte) => byte === 0), 'filter "none" and every pixel at grey level 0');
  });
}

/** Parse one MPEG audio frame header; throws on anything this project does not write. */
function parseMp3Header(buffer, offset) {
  const b1 = buffer[offset + 1];
  const b2 = buffer[offset + 2];
  const b3 = buffer[offset + 3];
  assert.equal(buffer[offset], 0xff, `frame sync at ${offset}`);
  assert.equal(b1 & 0xe0, 0xe0, `frame sync at ${offset}`);
  const version = (b1 >> 3) & 0x03;       // 3 = MPEG-1
  const layer = (b1 >> 1) & 0x03;         // 1 = Layer III
  const noCrc = b1 & 0x01;
  const bitrateIndex = b2 >> 4;
  const sampleRateIndex = (b2 >> 2) & 0x03;
  const padding = (b2 >> 1) & 0x01;
  const channelMode = b3 >> 6;            // 3 = mono
  assert.equal(version, 3, 'MPEG-1');
  assert.equal(layer, 1, 'Layer III');
  assert.equal(noCrc, 1, 'no CRC');
  const bitrate = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320][bitrateIndex] * 1000;
  const sampleRate = [44100, 48000, 32000][sampleRateIndex];
  assert.ok(bitrate > 0 && sampleRate > 0, 'a real bitrate and sample rate');
  return {
    bitrate, sampleRate, channelMode,
    frameBytes: Math.floor((144 * bitrate) / sampleRate) + padding,
  };
}

/** Walk consecutive frames to the end of the buffer; returns how many there were. */
function walkMp3Frames(buffer) {
  let offset = 0;
  let frames = 0;
  while (offset < buffer.length) {
    const header = parseMp3Header(buffer, offset);
    assert.equal(header.bitrate, MP3.bitrate);
    assert.equal(header.sampleRate, MP3.sampleRate);
    assert.equal(header.channelMode, 3, 'single channel');
    assert.equal(header.frameBytes, MP3.frameBytes);
    // Everything after the header is zero: no main data, no spectrum.
    assert.ok(buffer.subarray(offset + 4, offset + header.frameBytes).every((byte) => byte === 0),
      `frame ${frames}: side information and main data must be zero`);
    offset += header.frameBytes;
    frames++;
  }
  assert.equal(offset, buffer.length, 'the file ends on a frame boundary');
  return frames;
}

test('noop-0.1s.mp3 is a run of whole, silent MPEG-1 Layer III frames about 0.1 s long', () => {
  const mp3 = readBytes('noop-0.1s.mp3');
  const frames = walkMp3Frames(mp3);
  assert.equal(frames, MP3_STUB_FRAMES);
  // Chrome's container sniffer wants more than two consecutive valid frames.
  assert.ok(frames > 2);
  const seconds = (frames * MP3.samplesPerFrame) / MP3.sampleRate;
  assert.ok(seconds > 0.09 && seconds < 0.12, `duration ${seconds.toFixed(3)} s`);
});

/** Parse an ISO-BMFF box tree. Container boxes get `children`. */
function parseBoxes(buffer, start = 0, end = buffer.length) {
  const CONTAINERS = new Set(['moov', 'trak', 'mdia', 'minf', 'dinf', 'stbl']);
  const boxes = [];
  let offset = start;
  while (offset < end) {
    assert.ok(offset + 8 <= end, 'room for a box header');
    const size = buffer.readUInt32BE(offset);
    const type = buffer.subarray(offset + 4, offset + 8).toString('latin1');
    assert.ok(size >= 8 && offset + size <= end, `${type}: size ${size} fits its parent`);
    const node = { type, offset, size, body: buffer.subarray(offset + 8, offset + size) };
    if (CONTAINERS.has(type)) node.children = parseBoxes(buffer, offset + 8, offset + size);
    boxes.push(node);
    offset += size;
  }
  assert.equal(offset, end, 'boxes fill their parent exactly');
  return boxes;
}
const child = (boxes, ...names) => names.reduce((list, name) => {
  const found = list.find((b) => b.type === name);
  assert.ok(found, `missing box ${name}`);
  return found.children ?? [found];
}, boxes);
const only = (boxes, ...names) => child(boxes, ...names)[0];

test('noop-1s.mp4 is one audio track of the same silent frames, about 1 s long', () => {
  const mp4 = readBytes('noop-1s.mp4');
  const top = parseBoxes(mp4);
  assert.deepEqual(top.map((b) => b.type), ['ftyp', 'moov', 'mdat'], 'metadata before media data');
  assert.equal(top[0].body.subarray(0, 4).toString('latin1'), 'isom');

  const moov = top[1].children;
  assert.equal(moov.filter((b) => b.type === 'trak').length, 1, 'a single track');

  const mvhd = only(moov, 'mvhd').body;
  const movieTimescale = mvhd.readUInt32BE(12);
  const movieDuration = mvhd.readUInt32BE(16);
  const movieSeconds = movieDuration / movieTimescale;
  assert.ok(movieSeconds > 0.95 && movieSeconds < 1.05, `movie duration ${movieSeconds} s`);

  const mdia = child(moov, 'trak', 'mdia');
  const mdhd = only(mdia, 'mdhd').body;
  assert.equal(mdhd.readUInt32BE(12), MP3.sampleRate, 'media timescale is the sample rate');
  assert.equal(mdhd.readUInt32BE(16), MP4_STUB_FRAMES * MP3.samplesPerFrame, 'media duration in samples');
  assert.equal(only(mdia, 'hdlr').body.subarray(8, 12).toString('latin1'), 'soun', 'a sound track');

  const stbl = child(mdia, 'minf', 'stbl');
  const stsd = only(stbl, 'stsd').body;
  assert.equal(stsd.readUInt32BE(4), 1, 'one sample description');
  assert.equal(stsd.subarray(12, 16).toString('latin1'), 'mp4a');
  const entry = stsd.subarray(8);                       // the mp4a box
  assert.equal(entry.readUInt16BE(8 + 6), 1, 'data_reference_index');
  assert.equal(entry.readUInt16BE(8 + 16), MP3.channels, 'channel count');
  assert.equal(entry.readUInt32BE(8 + 24) >>> 16, MP3.sampleRate, 'sample rate');
  const esds = entry.subarray(8 + 28);
  assert.equal(esds.subarray(4, 8).toString('latin1'), 'esds');
  // ES_Descriptor(03) > DecoderConfigDescriptor(04): the object type says
  // what the samples are — 0x6B is MPEG-1 audio, i.e. these MP3 frames.
  assert.equal(esds[12], 0x03);
  const config = esds.indexOf(Buffer.from([0x04]), 14);
  assert.equal(esds[config + 2], 0x6b, 'objectTypeIndication: MPEG-1 audio');
  assert.equal(esds[config + 3], 0x15, 'streamType: audio');

  const stts = only(stbl, 'stts').body;
  assert.deepEqual([stts.readUInt32BE(4), stts.readUInt32BE(8), stts.readUInt32BE(12)],
    [1, MP4_STUB_FRAMES, MP3.samplesPerFrame], 'every sample lasts one frame');
  const stsc = only(stbl, 'stsc').body;
  assert.deepEqual([stsc.readUInt32BE(4), stsc.readUInt32BE(8), stsc.readUInt32BE(12), stsc.readUInt32BE(16)],
    [1, 1, MP4_STUB_FRAMES, 1], 'one chunk holding every sample');
  const stsz = only(stbl, 'stsz').body;
  assert.deepEqual([stsz.readUInt32BE(4), stsz.readUInt32BE(8)], [MP3.frameBytes, MP4_STUB_FRAMES]);

  // The chunk offset is an absolute file position: it must land on the first
  // frame, and the frames must fill the media data box exactly.
  const stco = only(stbl, 'stco').body;
  assert.equal(stco.readUInt32BE(4), 1);
  const chunkOffset = stco.readUInt32BE(8);
  const mdat = top[2];
  assert.equal(chunkOffset, mdat.offset + 8, 'the chunk starts where the media data starts');
  assert.equal(mdat.body.length, MP4_STUB_FRAMES * MP3.frameBytes);
  assert.equal(walkMp3Frames(mdat.body), MP4_STUB_FRAMES);
});

// ---------------------------------------------------------------------------
// The text files
// ---------------------------------------------------------------------------

test('the text stand-ins are the smallest valid document of their kind', () => {
  assert.equal(readText('noop.txt'), '\n');
  assert.equal(readText('noop.json'), '{}');
  assert.deepEqual(JSON.parse(readText('noop.json')), {});
  assert.match(readText('noop.css'), /^\/\*\*\/\n$/);
  assert.match(readText('noop.html'), /^<!DOCTYPE html><html>.*<body><\/body><\/html>\n$/);
  assert.match(readText('noop-vast2.xml'), /^<VAST version="2\.0"><\/VAST>\n$/);
  assert.match(readText('noop-vast3.xml'), /^<VAST version="3\.0"><\/VAST>\n$/);
  assert.match(readText('noop-vmap1.xml'),
    /^<vmap:VMAP xmlns:vmap="http:\/\/www\.iab\.net\/videosuite\/vmap" version="1\.0"><\/vmap:VMAP>\n$/);
});

// ---------------------------------------------------------------------------
// The scripts
// ---------------------------------------------------------------------------

const SCRIPT_FILES = redirectResourceFiles().filter((file) => file.endsWith('.js'));

test('no script names this extension or any other content blocker', () => {
  // Strings a contract requires, per file: the API being stood in for is
  // itself named after ad blocking.
  const REQUIRED = {
    'prebid-ads.js': ['isAdBlockActive'],
    'adthrive_abd.js': ['__adblocker'],
    'nofab.js': ['FuckAdBlock', 'BlockAdBlock', 'SniffAdBlock', 'fuckAdBlock', 'blockAdBlock', 'sniffAdBlock'],
  };
  for (const file of redirectResourceFiles()) {
    if (/\.(gif|png|mp3|mp4)$/.test(file)) continue;
    let text = readText(file);
    for (const allowed of REQUIRED[file] ?? []) text = text.replaceAll(allowed, '');
    assert.doesNotMatch(text, /nullify/i, `${file} names the extension`);
    assert.doesNotMatch(text, /u\s?block|\bubo\b|adguard|ghostery|adblock|ad[- ]block|content blocker/i,
      `${file} names a content blocker`);
    assert.doesNotMatch(text, /chrome-extension|\bextension\b/i, `${file} says where it came from`);
  }
});

test('google-ima.js keeps its Mozilla Public License notice and says it was modified', () => {
  const text = readText('google-ima.js');
  assert.match(text, /^\/\* This Source Code Form is subject to the terms of the Mozilla Public\n \* License, v\. 2\.0\./);
  assert.match(text, /http:\/\/mozilla\.org\/MPL\/2\.0\//);
  assert.match(text, /modified copy of the Firefox webcompat shim/);
  // No other script here carries someone else's licence.
  for (const file of SCRIPT_FILES.filter((f) => f !== 'google-ima.js')) {
    assert.doesNotMatch(readText(file), /General Public License|Mozilla Public|Copyright/i, file);
  }
  const readme = fs.readFileSync(path.join(DIR, 'README.md'), 'utf8');
  assert.match(readme, /google-ima\.js.*Mozilla Public License 2\.0/s, 'the licence is recorded next to the file');
});

test('every script parses as a classic script', () => {
  assert.ok(SCRIPT_FILES.length >= 15);
  for (const file of SCRIPT_FILES) {
    assert.doesNotThrow(() => new vm.Script(readText(file), { filename: file }), `${file} does not parse`);
  }
});

/**
 * A page for one script: a global that is its own `window`, a document that
 * records what is done to it, and clocks the test advances by hand.
 */
function makePage({ globals = {}, elements = {}, currentScriptSrc = null, readyState = 'complete' } = {}) {
  const timers = [];
  const frames = [];
  const created = [];
  const documentListeners = [];
  const errorListeners = [];
  const cookieWrites = [];
  const observers = [];

  const makeElement = (tag) => {
    const listeners = new Map();
    const element = {
      tagName: String(tag).toUpperCase(),
      attributes: {},
      children: [],
      style: { values: {}, setProperty(name, value, priority) { this.values[name] = [value, priority]; } },
      removed: false,
      setAttribute(name, value) { this.attributes[name] = String(value); },
      getAttribute(name) { return this.attributes[name] ?? null; },
      appendChild(node) { this.children.push(node); node.parent = this; return node; },
      remove() { this.removed = true; },
      addEventListener(type, fn) { listeners.set(type, [...(listeners.get(type) ?? []), fn]); },
      fire(type) { for (const fn of listeners.get(type) ?? []) fn({ type }); listeners.delete(type); },
    };
    Object.defineProperty(element, 'id', {
      get() { return this.attributes.id ?? ''; },
      set(value) { this.attributes.id = String(value); },
    });
    created.push(element);
    return element;
  };

  const document = {
    createElement: makeElement,
    querySelectorAll: (selector) => (elements[selector] ? elements[selector]() : []),
    currentScript: currentScriptSrc === null ? null : { src: currentScriptSrc },
    body: makeElement('body'),
    readyState,
    addEventListener: (type, fn, options) => { documentListeners.push({ type, fn, options }); },
  };
  Object.defineProperty(document, 'cookie', {
    get: () => '',
    set: (value) => { cookieWrites.push(value); },
  });

  const sandbox = {
    document,
    console: { error() {}, trace() {}, log() {} },
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeout() {},
    requestAnimationFrame: (fn) => { frames.push(fn); return frames.length; },
    addEventListener: (type, fn, capture) => { if (type === 'error') errorListeners.push({ fn, capture }); },
    MutationObserver: class {
      constructor(callback) { this.callback = callback; this.connected = false; observers.push(this); }
      observe(target, options) { this.connected = true; this.options = options; }
      disconnect() { this.connected = false; }
    },
    ...globals,
  };
  const context = vm.createContext(sandbox);
  vm.runInContext('this.window = this; this.self = this;', context);
  const win = vm.runInContext('this', context);

  return {
    win,
    document,
    created,
    cookieWrites,
    errorListeners,
    observers,
    timers,
    frames,
    documentListeners,
    load(file) { vm.runInContext(readText(file), context, { filename: file }); return this; },
    evaluate(code) { return vm.runInContext(code, context); },
    /** Evaluate in the page and bring the value out as plain data of this realm. */
    json(code) { return JSON.parse(vm.runInContext(`JSON.stringify(${code})`, context)); },
    /** Run every animation-frame callback queued so far (not ones they queue). */
    runFrame() { for (const fn of frames.splice(0)) fn(); },
    /** Run every timer queued so far. */
    runTimers() { for (const { fn } of timers.splice(0)) fn(); },
  };
}

test('noop.js runs and leaves the page as it found it', () => {
  const page = makePage();
  const before = Object.getOwnPropertyNames(page.win).sort();
  page.load('noop.js');
  assert.deepEqual(Object.getOwnPropertyNames(page.win).sort(), before);
  assert.equal(page.created.length, 1, 'nothing created beyond the test page\'s own body');
});

test('doubleclick_instream_ad_status.js reports that ads can play', () => {
  assert.equal(makePage().load('doubleclick_instream_ad_status.js').win.google_ad_status, 1);
});

test('prebid-ads.js sets the two flags a bait-script check reads', () => {
  const { win } = makePage().load('prebid-ads.js');
  assert.equal(win.canRunAds, true);
  assert.equal(win.isAdBlockActive, false);
});

test('adthrive_abd.js writes the short-lived cookie the publisher script reads', () => {
  const page = makePage().load('adthrive_abd.js');
  assert.equal(page.cookieWrites.length, 1);
  const [pair, ...attributes] = page.cookieWrites[0].split(/;\s*/);
  assert.equal(pair, '__adblocker=false');
  assert.ok(attributes.includes('path=/'));
  const expires = attributes.find((a) => a.startsWith('expires='));
  const seconds = (Date.parse(expires.slice(8)) - Date.now()) / 1000;
  assert.ok(seconds > 20 && seconds <= 31, `expires in ${seconds.toFixed(0)} s`);
});

test('chartbeat.js defines the API and lifts the anti-flicker style', () => {
  const hiders = [{ remove() { this.removed = true; } }, { remove() { this.removed = true; } }];
  const page = makePage({
    elements: { 'style[id^="chartbeat-flicker-control"]': () => hiders },
  }).load('chartbeat.js');
  assert.equal(typeof page.win.pSUPERFLY.activity, 'function');
  assert.equal(typeof page.win.pSUPERFLY.virtualPage, 'function');
  assert.ok(hiders.every((h) => h.removed === true), 'a page hidden behind the style stays hidden otherwise');
});

test('hd-main.js answers any method name with a function that does nothing', () => {
  const { win } = makePage().load('hd-main.js');
  assert.equal(win.L, win.J);
  assert.equal(win.L.Ad(), undefined);
  assert.equal(win.J.$j(1, 2, 3), undefined);
  assert.equal(win.L.anythingAtAll('x'), undefined);
  assert.equal(win.L.then, undefined, 'must not look like a promise');
  assert.equal(win.L[Symbol.iterator], undefined);
  assert.equal(`${typeof win.L.zk}`, 'function');
});

test('nitropay_ads.js defines the API once and leaves a page\'s own alone', () => {
  const fresh = makePage().load('nitropay_ads.js').win;
  assert.equal(typeof fresh.nitroAds.createAd, 'function');
  assert.equal(Array.isArray(fresh.nitroAds.queue) || fresh.nitroAds.queue.length === 0, true);

  const mine = { createAd: () => 'page', queue: ['x'] };
  const kept = makePage({ globals: { nitroAds: mine } }).load('nitropay_ads.js').win;
  assert.equal(kept.nitroAds, mine);
});

test('sensors-analytics.js defines the tracker surface', () => {
  const { win } = makePage().load('sensors-analytics.js');
  for (const method of ['init', 'quick', 'register', 'track']) {
    assert.equal(win.sensorsDataAnalytic201505[method]('a', {}), undefined, method);
  }
});

test('fingerprint2.js answers every entry point with no components and a per-load identifier', async () => {
  const page = makePage({ globals: { Promise } }).load('fingerprint2.js');
  const { Fingerprint2, Fingerprint } = page.win;
  assert.equal(Fingerprint2, Fingerprint);

  const calls = [];
  new Fingerprint2().get((id, components) => calls.push(['instance', id, components]));
  new Fingerprint2().get({ excludes: {} }, (id, components) => calls.push(['instance+options', id, components]));
  Fingerprint2.get((components) => calls.push(['static', components]));
  Fingerprint2.get({}, (components) => calls.push(['static+options', components]));
  assert.deepEqual(calls, [], 'callbacks are asynchronous, as the library\'s are');
  page.runTimers();

  assert.equal(calls.length, 4);
  const id = calls[0][1];
  assert.match(id, /^[0-9a-f]{32}$/);
  assert.equal(calls[1][1], id, 'one identifier per page load');
  assert.equal(calls[0][2].length, 0);
  assert.equal(calls[2][1].length, 0);
  assert.equal(calls[3][1].length, 0);
  assert.equal(Fingerprint2.x64hash128('anything', 31), id);
  assert.equal(Fingerprint2.getV18(), id);
  assert.equal((await Fingerprint2.getPromise()).length, 0);

  const other = makePage({ globals: { Promise } }).load('fingerprint2.js').win.Fingerprint2.getV18();
  assert.notEqual(other, id, 'a different identifier on the next load');
});

test('nofab.js fixes the detector\'s verdict at "not detected" and survives the page\'s own copy', () => {
  const page = makePage().load('nofab.js');
  const { win } = page;
  for (const name of ['FuckAdBlock', 'BlockAdBlock', 'SniffAdBlock']) {
    assert.equal(typeof win[name], 'function', name);
  }
  for (const name of ['fuckAdBlock', 'blockAdBlock', 'sniffAdBlock']) {
    const detector = win[name];
    const log = [];
    assert.equal(detector.onDetected(() => log.push('detected')), detector, 'chainable');
    assert.equal(detector.onNotDetected(() => log.push('not detected')), detector);
    assert.equal(detector.on(true, () => log.push('on(true)')), detector);
    assert.equal(detector.on(false, () => log.push('on(false)')), detector);
    assert.deepEqual(log, ['not detected', 'on(false)'], name);
    assert.equal(detector.check(), undefined);
    assert.equal(detector.setOption('checkOnLoad', false), undefined);
    assert.equal(detector.options.set('x', 1), undefined);
    assert.ok(detector instanceof win.FuckAdBlock);
  }

  // The real library, arriving later, assigns the same names.
  page.evaluate('window.fuckAdBlock = { onDetected: function (fn) { fn(); } }; window.FuckAdBlock = function Real() {};');
  const log = [];
  win.fuckAdBlock.onDetected(() => log.push('detected'));
  assert.deepEqual(log, [], 'the assignment must not have replaced the stand-in');
  new win.FuckAdBlock().onNotDetected(() => log.push('class kept'));
  assert.deepEqual(log, ['class kept'], 'nor the class');
});

test('nofab.js replaces a detector the page already defined', () => {
  const page = makePage();
  page.evaluate('var fuckAdBlock = { onDetected: function (fn) { fn(); return this; } };');
  page.load('nofab.js');
  const log = [];
  page.win.fuckAdBlock.onDetected(() => log.push('detected'));
  assert.deepEqual(log, []);
});

test('nobab2.js acts only when it answers for the script it stands in for', () => {
  const hit = makePage({ currentScriptSrc: 'https://cdn.adclixx.net/show.js' }).load('nobab2.js').win;
  assert.equal(hit.nH7eXzOsG, 858);
  for (const src of ['https://static.bannertrack.net/a', 'http://x.adnetasia.com/b.js', 'https://s.adtrackers.net/c']) {
    assert.equal(makePage({ currentScriptSrc: src }).load('nobab2.js').win.nH7eXzOsG, 858, src);
  }
  for (const src of ['https://example.com/adclixx.net/show.js', 'https://adclixx.net.evil.example/x', 'https://adclixx.net/x']) {
    assert.equal(makePage({ currentScriptSrc: src }).load('nobab2.js').win.nH7eXzOsG, undefined, src);
  }
  assert.equal(makePage().load('nobab2.js').win.nH7eXzOsG, undefined, 'no current script');
});

test('popads.js refuses the pop-under script\'s two globals and hides the error that causes', () => {
  const page = makePage().load('popads.js');
  let thrown = null;
  try {
    page.evaluate('window.PopAds = { init: function () {} };');
  } catch (err) {
    thrown = err;
  }
  assert.ok(thrown, 'the assignment must throw, which stops the script that made it');
  assert.equal(thrown.name, 'ReferenceError');
  assert.throws(() => page.evaluate('window.popns = 1;'));
  assert.equal(page.win.PopAds, undefined);

  // Its own error is swallowed before the page's handlers see it; others are not.
  assert.equal(page.errorListeners.length, 1);
  assert.equal(page.errorListeners[0].capture, true);
  const event = (message) => ({
    message, prevented: false, stopped: false,
    preventDefault() { this.prevented = true; },
    stopImmediatePropagation() { this.stopped = true; },
  });
  const own = event(`Uncaught ReferenceError: ${thrown.message}`);
  page.errorListeners[0].fn(own);
  assert.deepEqual([own.prevented, own.stopped], [true, true]);
  const unrelated = event('Uncaught TypeError: x is not a function');
  page.errorListeners[0].fn(unrelated);
  assert.deepEqual([unrelated.prevented, unrelated.stopped], [false, false]);
  // The marker says nothing: an opaque token, different on every page load.
  // (Not "contains no `ad`": random base-36 text does, one run in seventy.)
  assert.match(thrown.message, /^[a-z0-9]{8,}$/, 'the marker is an opaque token');
  const other = makePage().load('popads.js');
  assert.throws(() => other.evaluate('window.PopAds = 1;'), (err) => err.message !== thrown.message,
    'a second page load draws a new marker');
});

test('amazon_ads.js defines the legacy bidder\'s surface', () => {
  const { win } = makePage().load('amazon_ads.js');
  for (const method of ['getAds', 'getAdsCallback', 'getTokens', 'hasAds', 'setTargetingForGPTAsync', 'appendScriptTag']) {
    assert.equal(win.amznads[method](), undefined, method);
  }
  for (const name of ['amzn_ads', 'aax_write', 'aax_render_ad']) {
    assert.equal(typeof win[name], 'function', name);
  }
  const mine = () => 'page';
  assert.equal(makePage({ globals: { amzn_ads: mine } }).load('amazon_ads.js').win.amzn_ads, mine);
});

test('amazon_apstag.js answers fetchBids — now, later, and for calls queued before it loaded', () => {
  // The loader snippet, as publishers paste it: calls are queued as
  // [prefix, arguments] until the library replaces `apstag`.
  const page = makePage();
  page.evaluate(`
    var answered = [];
    (function (a) {
      function q(c, r) { a.apstag._Q.push([c, r]); }
      a.apstag = {
        init: function () { q('i', arguments); },
        fetchBids: function () { q('f', arguments); },
        setDisplayBids: function () {},
        targetingKeys: function () { return []; },
        _Q: [],
      };
    })(window);
    var early = apstag;
    apstag.init({ pubID: 'x' });
    apstag.fetchBids({ slots: [] }, function (bids) { answered.push(['queued', bids.length]); });
  `);
  assert.equal(page.evaluate('answered.length'), 0);

  page.load('amazon_apstag.js');
  assert.deepEqual(page.json('answered'), [['queued', 0]], 'the call made before loading is answered');

  page.evaluate(`
    apstag.fetchBids({ slots: [] }, function (bids) { answered.push(['direct', bids.length]); });
    early.fetchBids({ slots: [] }, function (bids) { answered.push(['old reference', bids.length]); });
    apstag.fetchBids({ slots: [] });
    apstag.init({});
    apstag.setDisplayBids();
  `);
  assert.deepEqual(page.json('answered'), [['queued', 0], ['direct', 0], ['old reference', 0]]);
  assert.equal(page.evaluate('apstag.targetingKeys().length'), 0);

  // Loaded with no snippet before it.
  const bare = makePage().load('amazon_apstag.js');
  let bids = null;
  bare.win.apstag.fetchBids({}, (b) => { bids = b; });
  assert.equal(bids.length, 0);
});

test('googletagservices_gpt.js accepts the publisher-tag API and runs queued commands in order', () => {
  const page = makePage();
  page.evaluate(`
    var order = [];
    var googletag = { cmd: [] };
    googletag.cmd.push(function () { order.push('queued 1'); });
    googletag.cmd.push(function () { throw new Error('a page bug'); });
    googletag.cmd.push(function () { order.push('queued 2'); });
  `);
  page.load('googletagservices_gpt.js');
  assert.deepEqual(page.json('order'), ['queued 1', 'queued 2'], 'one throwing command must not stop the rest');

  const { googletag } = page.win;
  assert.equal(googletag.apiReady, true);
  assert.equal(googletag.pubadsReady, true);
  assert.equal(page.evaluate('googletag.cmd.push(function () { order.push("immediate"); }); order[2]'), 'immediate');

  // The chain a typical tag writes.
  page.evaluate(`
    googletag.cmd.push(function () {
      var mapping = googletag.sizeMapping().addSize([1024, 768], [970, 250]).addSize([0, 0], [320, 50]).build();
      var slot = googletag.defineSlot('/1234/home', [[970, 250], [320, 50]], 'div-gpt-ad-1')
        .defineSizeMapping(mapping)
        .setTargeting('pos', 'top')
        .setCollapseEmptyDiv(true)
        .addService(googletag.pubads());
      googletag.pubads().setTargeting('section', 'news').enableSingleRequest();
      googletag.pubads().collapseEmptyDivs();
      googletag.pubads().addEventListener('slotRenderEnded', function () {}).setCentering(true);
      googletag.enableServices();
      googletag.display('div-gpt-ad-1');
      googletag.pubads().refresh([slot]);
      order.push(typeof slot.getSlotElementId(), slot.getTargeting('pos').length, googletag.pubads().getSlots().length);
    });
  `);
  assert.deepEqual(page.json('order.slice(3)'), ['string', 0, 0], 'the chain ran to its end');
  assert.equal(googletag.pubads(), googletag.pubads(), 'one service object');
  assert.equal(googletag.defineOutOfPageSlot('/1/x', 'd').addService(googletag.pubads()).getResponseInformation(), null);
  assert.equal(googletag.pubads().definePassback('/1/x', [1, 1]).setTargeting('a', 'b').display(), undefined);
  assert.equal(googletag.companionAds().addEventListener('x', () => {}), googletag.companionAds());
  assert.equal(googletag.content().setContent(), undefined);
  assert.equal(googletag.getVersion(), '');
  assert.equal(googletag.destroySlots(), undefined);

  // No page object beforehand.
  const bare = makePage().load('googletagservices_gpt.js').win.googletag;
  assert.equal(typeof bare.pubads().setTargeting, 'function');
});

test('googlesyndication_adsbygoogle.js reports itself loaded and marks each slot as served', () => {
  const makeSlot = () => {
    const slot = {
      attributes: { class: 'adsbygoogle' }, children: [],
      setAttribute(name, value) { this.attributes[name] = String(value); },
      appendChild(node) { this.children.push(node); return node; },
    };
    return slot;
  };
  const slots = [makeSlot(), makeSlot()];
  const pending = () => slots.filter((s) => !(s.attributes['data-ad-status'] && s.attributes['data-adsbygoogle-status']));
  const page = makePage({
    elements: { 'ins.adsbygoogle:not([data-ad-status][data-adsbygoogle-status])': pending },
  });
  // The standard snippet runs before the library does.
  page.evaluate('(adsbygoogle = window.adsbygoogle || []).push({});');
  assert.equal(page.win.adsbygoogle.loaded, undefined);

  page.load('googlesyndication_adsbygoogle.js');
  assert.equal(page.win.adsbygoogle.loaded, true, 'the first thing a detector reads');
  assert.equal(Array.isArray(page.win.adsbygoogle), false, 'the library replaces the queue with its own object');
  assert.equal(page.evaluate('(adsbygoogle = window.adsbygoogle || []).push({})'), undefined);

  for (const [index, slot] of slots.entries()) {
    assert.equal(slot.children.length, 1, 'one frame per slot');
    const frame = slot.children[0];
    assert.equal(frame.tagName, 'IFRAME');
    assert.equal(frame.id, `aswift_${index + 1}`);
    assert.equal(frame.attributes.name, frame.id);
    assert.doesNotMatch(frame.attributes.sandbox, /allow-same-origin/, 'the frame must not be readable by the page');
    // An unstyled frame is 300x150 with a border: where nothing hides the
    // slot, that is an empty box in the page. One pixel gives the slot a
    // size a detector can measure and the reader nothing to look at.
    assert.deepEqual(frame.style.values, {
      width: ['1px', 'important'],
      height: ['1px', 'important'],
      border: ['0', 'important'],
    }, 'the frame takes one pixel and draws nothing');
    assert.equal(slot.attributes['data-adsbygoogle-status'], 'loading');
    frame.fire('load');
    assert.equal(slot.attributes['data-adsbygoogle-status'], 'done');
    assert.equal(slot.attributes['data-ad-status'], 'filled');
    assert.equal(frame.attributes['data-load-complete'], 'true');
  }

  // A slot added later is served when the page pushes for it — within the
  // push, not on an animation frame: a background tab gets no frames, and
  // the page's own "was my slot served" timer still runs there.
  slots.push(makeSlot());
  page.win.adsbygoogle.push({});
  assert.equal(slots[2].children.length, 1, 'served before push() returns');
  assert.equal(slots[2].children[0].id, 'aswift_3');
  assert.equal(slots[0].children.length, 1, 'a served slot is not served twice');

  // A slot that cannot take a frame must not break the page's own push(),
  // nor keep the slots after it from being served.
  const broken = makeSlot();
  broken.appendChild = () => { throw new Error('detached'); };
  slots.push(broken, makeSlot());
  assert.doesNotThrow(() => page.win.adsbygoogle.push({}));
  assert.equal(slots[4].children.length, 1, 'the slot after the broken one is served in the same pass');
  slots.splice(3, 1);

  // Nothing is left running: no observer over the document, no timer, no
  // frame callback. The page pays for this script when it pushes, and never
  // otherwise.
  assert.equal(page.observers.length, 0, 'no MutationObserver');
  assert.equal(page.timers.length, 0, 'no timer');
  assert.equal(page.frames.length, 0, 'no animation-frame callback');
  assert.equal(page.documentListeners.length, 0, 'the document was complete: nothing to wait for');
});

test('googlesyndication_adsbygoogle.js serves slots parsed after it ran, once, when the document is in', () => {
  const makeSlot = () => ({
    attributes: { class: 'adsbygoogle' }, children: [],
    setAttribute(name, value) { this.attributes[name] = String(value); },
    appendChild(node) { this.children.push(node); return node; },
  });
  const slots = [];
  const pending = () => slots.filter((s) => !(s.attributes['data-ad-status'] && s.attributes['data-adsbygoogle-status']));
  // A stand-in comes from the package, not the network: it can run before
  // the parser has reached the first slot.
  const page = makePage({
    readyState: 'loading',
    elements: { 'ins.adsbygoogle:not([data-ad-status][data-adsbygoogle-status])': pending },
  });
  page.load('googlesyndication_adsbygoogle.js');
  assert.equal(page.win.adsbygoogle.loaded, true);

  // The parser reaches two slots; the page never pushes for them.
  slots.push(makeSlot(), makeSlot());
  assert.equal(page.documentListeners.length, 1, 'one listener, for the end of parsing');
  const [listener] = page.documentListeners;
  assert.equal(listener.type, 'DOMContentLoaded');
  assert.equal(listener.options?.once, true, 'it runs once and is gone');
  listener.fn({ type: 'DOMContentLoaded' });
  assert.deepEqual(slots.map((s) => s.children.length), [1, 1]);

  assert.equal(page.observers.length, 0, 'no MutationObserver');
  assert.equal(page.timers.length, 0, 'no timer');
  assert.equal(page.frames.length, 0, 'no animation-frame callback');
});

test('google-analytics_analytics.js calls back every way a page waits on analytics.js', () => {
  const page = makePage();
  // The loader snippet: `ga` is a queue until the library arrives.
  page.evaluate(`
    var log = [];
    window.GoogleAnalyticsObject = 'ga';
    window.ga = function () { (window.ga.q = window.ga.q || []).push(arguments); };
    ga('create', 'UA-1-1', 'auto');
    ga('send', 'pageview', { hitCallback: function () { log.push('queued hitCallback'); } });
    ga(function (tracker) { log.push('ready:' + typeof tracker.get); });
  `);
  page.load('google-analytics_analytics.js');
  assert.deepEqual(page.json('log'), ['queued hitCallback', 'ready:function']);
  assert.equal(page.win.ga.loaded, true);

  page.evaluate(`
    ga('send', 'event', 'outbound', 'click', 'https://example.org/', { hitCallback: function () { log.push('fields object'); } });
    ga('send', 'event', 'x', 'y', 'hitCallback', function () { log.push('positional'); });
    ga('send', { hitType: 'event', hitCallback: function () { log.push('single object'); } });
    ga('set', 'anonymizeIp', true);
    ga();
    ga.getAll()[0].send('event', { hitCallback: function () { log.push('tracker.send'); } });
    ga.create('UA-2', 'auto').set('x', 1);
    ga.getByName('t0').get('clientId');
    ga.remove('t0');
    ga('send', 'event', { hitCallback: function () { throw new Error('a page bug'); } });
    log.push('still running');
  `);
  assert.deepEqual(page.json('log.slice(2)'),
    ['fields object', 'positional', 'single object', 'tracker.send', 'still running']);
});

test('google-analytics_analytics.js honours a renamed global', () => {
  const page = makePage();
  page.evaluate(`
    var called = 0;
    window.GoogleAnalyticsObject = '__tracker';
    window.__tracker = function () { (window.__tracker.q = window.__tracker.q || []).push(arguments); };
    __tracker('send', 'pageview', { hitCallback: function () { called++; } });
  `);
  page.load('google-analytics_analytics.js');
  assert.equal(page.evaluate('called'), 1);
  assert.equal(page.win.__tracker.loaded, true);
  assert.equal(page.win.ga, undefined, 'only the name the page chose');
});

test('google-analytics_analytics.js releases what a page parks on the tag manager', () => {
  const page = makePage();
  page.evaluate(`
    var log = [];
    window.dataLayer = [];
    dataLayer.hide = { end: function () { log.push('page shown'); } };
    function gtag() { dataLayer.push(arguments); }
    dataLayer.push({ event: 'early', eventCallback: function () { log.push('early eventCallback'); } });
  `);
  page.load('google-analytics_analytics.js');
  assert.deepEqual(page.json('log'), ['page shown'], 'the anti-flicker hide ends at once');
  page.runTimers();
  assert.deepEqual(page.json('log'), ['page shown', 'early eventCallback']);

  page.evaluate(`
    var length = dataLayer.push({ event: 'formSubmit', eventCallback: function () { log.push('eventCallback'); } });
    gtag('event', 'conversion', { send_to: 'AW-1', event_callback: function () { log.push('event_callback'); } });
    gtag('config', 'G-1');
    dataLayer.push({ event: 'plain' }, 'a string', null);
    dataLayer.hide.end();
  `);
  assert.equal(page.evaluate('length'), 2, 'push still pushes, and still returns the length');
  assert.equal(page.evaluate('dataLayer.length'), 7);
  assert.equal(page.evaluate('log.length'), 2, 'callbacks are asynchronous; the hide is not ended twice');
  page.runTimers();
  assert.deepEqual(page.json('log.slice(2)'), ['eventCallback', 'event_callback']);

  // No dataLayer, no ga queue: still defines ga and does not throw.
  const bare = makePage().load('google-analytics_analytics.js').win;
  assert.equal(typeof bare.ga, 'function');
  assert.equal(bare.dataLayer, undefined, 'it must not invent a dataLayer the page did not create');
});

test('google-ima.js defines the SDK surface without touching the page', () => {
  const page = makePage().load('google-ima.js');
  const { ima } = page.win.google;
  assert.match(ima.VERSION, /^\d+\.\d+\.\d+$/);
  for (const name of ['AdDisplayContainer', 'AdsLoader', 'AdsRequest', 'AdsRenderingSettings', 'AdError',
    'AdErrorEvent', 'AdEvent', 'AdsManagerLoadedEvent', 'ImaSdkSettings', 'UniversalAdIdInfo']) {
    assert.equal(typeof ima[name], 'function', name);
  }
  assert.equal(ima.AdEvent.Type.ALL_ADS_COMPLETED, 'allAdsCompleted');
  assert.equal(ima.AdErrorEvent.Type.AD_ERROR, 'adError');
  assert.equal(ima.ViewMode.NORMAL, 'normal');
  assert.equal(ima.OmidVerificationVendor.GOOGLE, 2);
  assert.equal(ima.settings.setLocale('en'), undefined);
  assert.equal(ima.settings.getLocale(), 'en');
  assert.equal(new ima.UniversalAdIdInfo().getAdIdValue(), '');
  assert.equal(new ima.AdError('t', 1, 1, 'm').getInnerError(), null);
  assert.deepEqual(page.created.map((e) => e.tagName), ['BODY'], 'loading it creates no element — no test <video>');
});

test('google-ima.js does not replace an SDK that is already there', () => {
  const real = { VERSION: '3.700.0' };
  const page = makePage({ globals: { google: { ima: real } } }).load('google-ima.js');
  assert.equal(page.win.google.ima, real);
});

test('google-ima.js walks a player through an ad break that ends with content resumed', () => {
  const page = makePage().load('google-ima.js');
  const { ima } = page.win.google;

  const container = page.document.createElement('div');
  const display = new ima.AdDisplayContainer(container, {});
  display.initialize();
  assert.equal(container.children.length, 1, 'the SDK populates the container it is given');
  assert.deepEqual(container.children[0].style.values.display, ['none', 'important']);

  const loader = new ima.AdsLoader(display);
  const seen = [];
  let manager = null;
  const context = { tag: 'preroll' };
  loader.addEventListener(ima.AdsManagerLoadedEvent.Type.ADS_MANAGER_LOADED, (event) => {
    seen.push(event.type);
    assert.equal(event.getUserRequestContext(), context);
    manager = event.getAdsManager({}, new ima.AdsRenderingSettings());
    for (const type of Object.values(ima.AdEvent.Type)) {
      manager.addEventListener(type, (e) => seen.push(e.type));
    }
    manager.init(640, 360, ima.ViewMode.NORMAL);
    manager.start();
  });
  loader.addEventListener(ima.AdErrorEvent.Type.AD_ERROR, (event) => {
    seen.push(`${event.type}:${event.getError().getErrorCode()}`);
    assert.equal(event.getUserRequestContext(), context);
  });

  const request = new ima.AdsRequest();
  request.adTagUrl = 'https://pubads.g.doubleclick.net/gampad/ads?x=1';
  loader.requestAds(request, context);
  assert.deepEqual(seen, [], 'nothing happens synchronously');

  page.runFrame();
  assert.deepEqual(seen, ['adsManagerLoaded', 'adError:1205'],
    'the manager arrives, then the SDK\'s own "playback prevented" error');

  page.runFrame();
  const breakEvents = seen.slice(2);
  assert.deepEqual(breakEvents, [
    'loaded', 'contentPauseRequested', 'start', 'adBuffering', 'firstQuartile', 'midpoint',
    'thirdQuartile', 'complete', 'contentResumeRequested', 'allAdsCompleted',
  ]);
  // Whatever else a player does, the last word on its content is "resume".
  const lastPause = breakEvents.lastIndexOf('contentPauseRequested');
  const lastResume = breakEvents.lastIndexOf('contentResumeRequested');
  assert.ok(lastResume > lastPause);
  assert.equal(manager.getCurrentAd().getUniversalAdIds()[0].getAdIdValue(), '');
  assert.equal(manager.getRemainingTime(), 0);
  assert.equal(page.created.filter((e) => e.tagName === 'VIDEO').length, 0);
});

test('google-ima.js reports LOADED from init() when the player asked for preloading', () => {
  const page = makePage().load('google-ima.js');
  const { ima } = page.win.google;
  const loader = new ima.AdsLoader();
  const seen = [];
  loader.addEventListener('adsManagerLoaded', (event) => {
    const settings = new ima.AdsRenderingSettings();
    settings.enablePreloading = true;
    const manager = event.getAdsManager({}, settings);
    manager.addEventListener(ima.AdEvent.Type.LOADED, () => seen.push('loaded'));
    manager.init(640, 360, ima.ViewMode.NORMAL);
  });
  loader.requestAds(new ima.AdsRequest());
  page.runFrame();
  assert.deepEqual(seen, ['loaded'], 'a player that waits for LOADED before start() must get it');
});
