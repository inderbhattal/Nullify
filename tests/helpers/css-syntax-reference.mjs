// A CSS Syntax Level 3 tokenizer and rule-level parser, written from the
// specification's algorithms (§4 Tokenization, §5 Parsing) for an independent
// review of the sheets the service worker builds, and kept as the reference
// the worker's own check is tested against
// (src/shared/css-self-contained.js, which was written separately and reads
// structure only). It is not a browser. It shows where a browser's parser
// would put rule boundaries in the text the worker hands to insertCSS.

const isNewline = (c) => c === '\n';
const isWs = (c) => c === '\n' || c === '\t' || c === ' ';
const isDigit = (c) => c !== undefined && c >= '0' && c <= '9';
const isHex = (c) => c !== undefined && /^[0-9a-fA-F]$/.test(c);
const isIdentStart = (c) => c !== undefined && (/^[A-Za-z_]$/.test(c) || c.codePointAt(0) >= 0x80);
const isIdent = (c) => isIdentStart(c) || isDigit(c) || c === '-';
const nonPrintable = (c) => {
  if (c === undefined) return false;
  const n = c.codePointAt(0);
  return (n >= 0 && n <= 8) || n === 0xb || (n >= 0xe && n <= 0x1f) || n === 0x7f;
};

export function preprocess(input) {
  return input.replace(/\r\n|\r|\f/g, '\n').replace(/\u0000/g, '\ufffd');
}

export function tokenize(raw) {
  const s = Array.from(preprocess(raw));
  // offsets are in code points of the preprocessed text
  const tokens = [];
  const errors = [];
  let i = 0;
  const validEscape = (a, b) => a === '\\' && b !== undefined && !isNewline(b);
  const validEscapeAt = (k) => s[i + k] === '\\' && s[i + k + 1] !== undefined && !isNewline(s[i + k + 1]);
  const startsIdent = (k = 0) => {
    const a = s[i + k]; const b = s[i + k + 1]; const c = s[i + k + 2];
    if (a === '-') return isIdentStart(b) || b === '-' || validEscape(b, c);
    if (isIdentStart(a)) return true;
    if (a === '\\') return validEscape(a, b);
    return false;
  };
  const startsNumber = (k = 0) => {
    const a = s[i + k]; const b = s[i + k + 1]; const c = s[i + k + 2];
    if (a === '+' || a === '-') return isDigit(b) || (b === '.' && isDigit(c));
    if (a === '.') return isDigit(b);
    return isDigit(a);
  };
  function consumeEscaped() {
    // the backslash has been consumed
    const c = s[i];
    if (c === undefined) { errors.push('eof-in-escape'); return '\ufffd'; }
    if (isHex(c)) {
      let hex = '';
      while (hex.length < 6 && isHex(s[i])) hex += s[i++];
      if (isWs(s[i])) i++;
      const n = parseInt(hex, 16);
      if (n === 0 || n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff)) return '\ufffd';
      return String.fromCodePoint(n);
    }
    i++;
    return c;
  }
  function consumeIdentSeq() {
    let out = '';
    for (;;) {
      const c = s[i];
      if (isIdent(c)) { out += c; i++; } else if (validEscapeAt(0)) { i++; out += consumeEscaped(); } else return out;
    }
  }
  function consumeString(end, start) {
    let value = '';
    for (;;) {
      const c = s[i++];
      if (c === end) return { type: 'string', value, start, end: i };
      if (c === undefined) { i--; errors.push('eof-in-string'); return { type: 'string', value, start, end: i, unterminated: true }; }
      if (isNewline(c)) { i--; errors.push('newline-in-string'); return { type: 'bad-string', start, end: i }; }
      if (c === '\\') {
        if (s[i] === undefined) { /* nothing */ } else if (isNewline(s[i])) i++; else value += consumeEscaped();
      } else value += c;
    }
  }
  function consumeBadUrlRemnants() {
    for (;;) {
      const c = s[i++];
      if (c === ')' || c === undefined) { if (c === undefined) i--; return; }
      if (validEscape(c, s[i])) consumeEscaped();
    }
  }
  function consumeUrl(start) {
    let value = '';
    while (isWs(s[i])) i++;
    for (;;) {
      const c = s[i++];
      if (c === ')') return { type: 'url', value, start, end: i };
      if (c === undefined) { i--; errors.push('eof-in-url'); return { type: 'url', value, start, end: i, unterminated: true }; }
      if (isWs(c)) {
        while (isWs(s[i])) i++;
        if (s[i] === ')' || s[i] === undefined) { if (s[i] === ')') i++; else errors.push('eof-in-url'); return { type: 'url', value, start, end: i }; }
        consumeBadUrlRemnants(); errors.push('bad-url'); return { type: 'bad-url', start, end: i };
      }
      if (c === '"' || c === '\'' || c === '(' || nonPrintable(c)) { errors.push('bad-url'); consumeBadUrlRemnants(); return { type: 'bad-url', start, end: i }; }
      if (c === '\\') {
        if (validEscape(c, s[i])) value += consumeEscaped(); else { errors.push('bad-url'); consumeBadUrlRemnants(); return { type: 'bad-url', start, end: i }; }
      } else value += c;
    }
  }
  function consumeIdentLike(start) {
    const name = consumeIdentSeq();
    if (name.toLowerCase() === 'url' && s[i] === '(') {
      i++;
      while (isWs(s[i]) && isWs(s[i + 1])) i++;
      if (s[i] === '"' || s[i] === '\'' || (isWs(s[i]) && (s[i + 1] === '"' || s[i + 1] === '\''))) return { type: 'function', value: name, start, end: i };
      return consumeUrl(start);
    }
    if (s[i] === '(') { i++; return { type: 'function', value: name, start, end: i }; }
    return { type: 'ident', value: name, start, end: i };
  }
  function consumeNumber() {
    let repr = '';
    if (s[i] === '+' || s[i] === '-') repr += s[i++];
    while (isDigit(s[i])) repr += s[i++];
    if (s[i] === '.' && isDigit(s[i + 1])) { repr += s[i++]; while (isDigit(s[i])) repr += s[i++]; }
    if ((s[i] === 'e' || s[i] === 'E') && (isDigit(s[i + 1]) || ((s[i + 1] === '+' || s[i + 1] === '-') && isDigit(s[i + 2])))) {
      repr += s[i++]; if (s[i] === '+' || s[i] === '-') repr += s[i++];
      while (isDigit(s[i])) repr += s[i++];
    }
    return repr;
  }
  function consumeNumeric(start) {
    const repr = consumeNumber();
    if (startsIdent()) { const unit = consumeIdentSeq(); return { type: 'dimension', value: repr, unit, start, end: i }; }
    if (s[i] === '%') { i++; return { type: 'percentage', value: repr, start, end: i }; }
    return { type: 'number', value: repr, start, end: i };
  }
  for (;;) {
    // comments
    while (s[i] === '/' && s[i + 1] === '*') {
      i += 2;
      for (;;) {
        if (s[i] === undefined) { errors.push('eof-in-comment'); break; }
        if (s[i] === '*' && s[i + 1] === '/') { i += 2; break; }
        i++;
      }
    }
    const start = i;
    const c = s[i++];
    if (c === undefined) { tokens.push({ type: 'eof', start, end: start }); break; }
    if (isWs(c)) { while (isWs(s[i])) i++; tokens.push({ type: 'ws', start, end: i }); continue; }
    if (c === '"' || c === '\'') { tokens.push(consumeString(c, start)); continue; }
    if (c === '#') {
      if (isIdent(s[i]) || validEscapeAt(0)) { const value = consumeIdentSeq(); tokens.push({ type: 'hash', value, start, end: i }); } else tokens.push({ type: 'delim', value: c, start, end: i });
      continue;
    }
    if ('(),:;[]{}'.includes(c)) { tokens.push({ type: c, start, end: i }); continue; }
    if (c === '+' || c === '.') {
      i--; if (startsNumber()) tokens.push(consumeNumeric(start)); else { i++; tokens.push({ type: 'delim', value: c, start, end: i }); }
      continue;
    }
    if (c === '-') {
      i--;
      if (startsNumber()) tokens.push(consumeNumeric(start));
      else if (s[i + 1] === '-' && s[i + 2] === '>') { i += 3; tokens.push({ type: 'cdc', start, end: i }); } else if (startsIdent()) tokens.push(consumeIdentLike(start));
      else { i++; tokens.push({ type: 'delim', value: c, start, end: i }); }
      continue;
    }
    if (c === '<') {
      if (s[i] === '!' && s[i + 1] === '-' && s[i + 2] === '-') { i += 3; tokens.push({ type: 'cdo', start, end: i }); } else tokens.push({ type: 'delim', value: c, start, end: i });
      continue;
    }
    if (c === '@') {
      if (startsIdent()) { const value = consumeIdentSeq(); tokens.push({ type: 'at', value, start, end: i }); } else tokens.push({ type: 'delim', value: c, start, end: i });
      continue;
    }
    if (c === '\\') {
      if (validEscape(c, s[i])) { i--; tokens.push(consumeIdentLike(start)); } else { errors.push('bad-escape'); tokens.push({ type: 'delim', value: c, start, end: i }); }
      continue;
    }
    if (isDigit(c)) { i--; tokens.push(consumeNumeric(start)); continue; }
    if (isIdentStart(c)) { i--; tokens.push(consumeIdentLike(start)); continue; }
    tokens.push({ type: 'delim', value: c, start, end: i });
  }
  return { tokens, errors, text: s };
}

const MIRROR = { '{': '}', '[': ']', '(': ')' };

/** Top-level rules of a style sheet: [{kind:'qualified'|'at', name?, prelude, block, start, end, eof}] */
export function parseSheet(raw) {
  const { tokens, errors, text } = tokenize(raw);
  let p = 0;
  const src = (a, b) => text.slice(a, b).join('');
  const rules = [];
  const parseErrors = [...errors];
  function consumeBlock(open) {
    // tokens[p-1] is the opening token
    const endType = MIRROR[open.type];
    for (;;) {
      const t = tokens[p++];
      if (t.type === endType) return { start: open.start, end: t.end, closed: true };
      if (t.type === 'eof') { p--; parseErrors.push(`eof-in-${open.type}-block`); return { start: open.start, end: t.start, closed: false }; }
      p--; consumeComponent();
    }
  }
  function consumeFunction() {
    for (;;) {
      const t = tokens[p++];
      if (t.type === ')') return;
      if (t.type === 'eof') { p--; parseErrors.push('eof-in-function'); return; }
      p--; consumeComponent();
    }
  }
  function consumeComponent() {
    const t = tokens[p++];
    if (t.type === '{' || t.type === '[' || t.type === '(') return consumeBlock(t);
    if (t.type === 'function') return consumeFunction(t);
    return t;
  }
  for (;;) {
    const t = tokens[p];
    if (t.type === 'eof') break;
    if (t.type === 'ws' || t.type === 'cdo' || t.type === 'cdc') { p++; continue; }
    const start = t.start;
    if (t.type === 'at') {
      p++;
      let rule = null;
      for (;;) {
        const u = tokens[p++];
        if (u.type === ';') { rule = { kind: 'at', name: t.value, prelude: src(t.end, u.start).trim(), block: null, start, end: u.end }; break; }
        if (u.type === 'eof') { p--; parseErrors.push('eof-in-at-rule'); rule = { kind: 'at', name: t.value, prelude: src(t.end, u.start).trim(), block: null, start, end: u.start, eof: true }; break; }
        if (u.type === '{') { const b = consumeBlock(u); rule = { kind: 'at', name: t.value, prelude: src(t.end, u.start).trim(), block: src(b.start + 1, b.closed ? b.end - 1 : b.end), start, end: b.end, eof: !b.closed }; break; }
        p--; consumeComponent();
      }
      rules.push(rule);
      continue;
    }
    // qualified rule
    let rule = null;
    for (;;) {
      const u = tokens[p++];
      if (u.type === 'eof') { p--; parseErrors.push('eof-in-qualified-rule-prelude'); rule = { kind: 'lost', prelude: src(start, u.start).trim(), start, end: u.start, eof: true }; break; }
      if (u.type === '{') { const b = consumeBlock(u); rule = { kind: 'qualified', prelude: src(start, u.start).trim(), block: src(b.start + 1, b.closed ? b.end - 1 : b.end), start, end: b.end, eof: !b.closed }; break; }
      p--; consumeComponent();
    }
    rules.push(rule);
  }
  return { rules, errors: parseErrors };
}

/** Declarations of a style rule's block (no nesting): [{name, value, important}] plus what was dropped. */
export function parseDeclarations(raw) {
  const { tokens, text } = tokenize(raw);
  const src = (a, b) => text.slice(a, b).join('');
  let p = 0;
  const out = [];
  const dropped = [];
  function skipComponent() {
    const t = tokens[p++];
    if (t.type === '{' || t.type === '[' || t.type === '(' || t.type === 'function') {
      const endType = t.type === 'function' ? ')' : MIRROR[t.type];
      for (;;) {
        const u = tokens[p];
        if (u.type === 'eof') return { unclosed: true };
        if (u.type === endType) { p++; return {}; }
        const r = skipComponent();
        if (r?.unclosed) return r;
      }
    }
    return {};
  }
  for (;;) {
    const t = tokens[p];
    if (t.type === 'eof') break;
    if (t.type === 'ws' || t.type === ';') { p++; continue; }
    // collect component values up to the next top-level ';'
    const first = p;
    let unclosed = false;
    while (tokens[p].type !== ';' && tokens[p].type !== 'eof') { const r = skipComponent(); if (r?.unclosed) { unclosed = true; break; } }
    const last = p;
    const span = tokens.slice(first, last);
    const textOf = src(tokens[first].start, tokens[last].start);
    if (t.type !== 'ident') { dropped.push({ text: textOf, why: t.type === 'at' ? 'at-rule' : 'not-an-ident', unclosed }); continue; }
    let k = 1;
    while (span[k]?.type === 'ws') k++;
    if (span[k]?.type !== ':') { dropped.push({ text: textOf, why: 'no-colon', unclosed }); continue; }
    let v = span.slice(k + 1);
    while (v.length && v[v.length - 1].type === 'ws') v.pop();
    while (v.length && v[0].type === 'ws') v.shift();
    let important = false;
    if (v.length >= 2) {
      const b = v[v.length - 1];
      let a = v.length - 2;
      while (a >= 0 && v[a].type === 'ws') a--;
      if (b.type === 'ident' && b.value.toLowerCase() === 'important' && a >= 0 && v[a].type === 'delim' && v[a].value === '!') {
        important = true; v = v.slice(0, a);
        while (v.length && v[v.length - 1].type === 'ws') v.pop();
      }
    }
    const value = v.length ? src(v[0].start, v[v.length - 1].end) : '';
    const bad = v.some((tok) => tok.type === 'bad-string' || tok.type === 'bad-url' || (tok.type === 'delim' && tok.value === '!' && !t.value.startsWith('--')));
    out.push({ name: t.value, value, important, unclosed, bad, hasUrl: v.some((tok) => tok.type === 'url' || (tok.type === 'function' && /^(url|image-set|-webkit-image-set|src|image)$/i.test(tok.value))) });
  }
  return { declarations: out, dropped };
}
