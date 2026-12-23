const BARE_KEY_START = /[A-Za-z_]/u;
const BARE_KEY_PART = /[A-Za-z0-9_-]/u;
const NUMBER = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/uy;
const MAX_REPAIRS = 64;

export function normalizeFinishReason(value) {
  const reason = String(value ?? '').trim().toLowerCase();
  if (reason === 'end_turn') return 'stop';
  if (!reason) return '';
  return ['stop', 'length', 'max_tokens', 'content_filter', 'tool_calls', 'function_call'].includes(reason) ? reason : 'other';
}

function scanner(source, { trailingCommasOnly = false, requireOperations = true, allowExtraArrayObjectClose = false } = {}) {
  let index = 0;
  let output = '';
  const operations = [];
  let duplicateKey = false;

  const addOperation = (type, at, value = '') => {
    if (trailingCommasOnly && type !== 'remove-trailing-comma') throw new SyntaxError('non-trailing-json-repair');
    if (operations.length >= MAX_REPAIRS) throw new SyntaxError('too-many-json-symbol-repairs');
    operations.push(Object.freeze({ type, index: at, value }));
  };
  const whitespace = () => {
    const start = index;
    while (/\s/u.test(source[index] ?? '')) index += 1;
    output += source.slice(start, index);
    return index - start;
  };
  const valueStart = char => char === '{' || char === '[' || char === '"' || char === '-' || /[0-9]/u.test(char ?? '') || char === 't' || char === 'f' || char === 'n';

  const stringToken = ({ value = false, containerClose = null } = {}) => {
    if (source[index] !== '"') return null;
    let raw = '"';
    let pairedQuote = -1;
    index += 1;
    while (index < source.length) {
      const char = source[index];
      if (char === '"') {
        if (value) {
          // Keep a real outer close; only the remaining pair candidate stays literal.
          if (index === pairedQuote) {
            pairedQuote = -1;
            if (!isOuterStringEnd(index, containerClose)) {
              addOperation('escape-string-quote', index, '\\');
              raw += '\\"';
              index += 1;
              continue;
            }
          }
          let boundary = index + 1;
          while (/\s/u.test(source[boundary] ?? '')) boundary += 1;
          const separatedNextToken = boundary > index + 1 && (valueStart(source[boundary]) || BARE_KEY_START.test(source[boundary] ?? ''));
          const closesValue = boundary === source.length || [',', '}', ']'].includes(source[boundary]) || separatedNextToken;
          if (!closesValue) {
            const nextKey = inspectKey(index + 1);
            if (nextKey?.kind === 'bare' && nextKey.colon) {
              let valueAt = nextKey.valueAt + 1;
              while (/\s/u.test(source[valueAt] ?? '')) valueAt += 1;
              if (valueStart(source[valueAt])) return null;
            }
            let paired = index + 1;
            while (paired < source.length) {
              if (source[paired] === '\\') { paired += 2; continue; }
              if (source[paired] === '"') break;
              paired += 1;
            }
            if (paired >= source.length || paired === index + 1) return null;
            let afterPair = paired + 1;
            while (/\s/u.test(source[afterPair] ?? '')) afterPair += 1;
            if (source[afterPair] === ':') return null;
            pairedQuote = paired;
            addOperation('escape-string-quote', index, '\\');
            raw += '\\"';
            index += 1;
            continue;
          }
        }
        raw += '"';
        index += 1;
        let decoded;
        try { decoded = JSON.parse(raw); } catch { return null; }
        output += raw;
        return { kind: 'string', decoded };
      }
      if (char === '\\') {
        const escapeStart = index;
        index += 1;
        const escape = source[index];
        if (escape === 'u') {
          if (!/^[0-9a-fA-F]{4}$/u.test(source.slice(index + 1, index + 5))) return null;
          index += 5;
          raw += source.slice(escapeStart, index);
          continue;
        }
        if (!/["\\/bfnrt]/u.test(escape ?? '')) return null;
        index += 1;
        raw += source.slice(escapeStart, index);
        continue;
      }
      if (char.charCodeAt(0) <= 0x1f) return null;
      raw += char;
      index += 1;
    }
    return null;
  };

  const bareKeyToken = () => {
    if (!BARE_KEY_START.test(source[index] ?? '')) return null;
    const start = index;
    index += 1;
    while (BARE_KEY_PART.test(source[index] ?? '')) index += 1;
    const raw = source.slice(start, index);
    if (source[index] === '"') {
      addOperation('insert-key-opening-quote', start, '"');
      output += `"${raw}`;
      index += 1;
      output += '"';
      return { key: raw };
    }
    addOperation('quote-bare-key', start, '""');
    output += `"${raw}"`;
    return { key: raw };
  };

  const inspectKey = at => {
    let cursor = at;
    if (source[cursor] === '"') {
      cursor += 1;
      let decoded = '';
      while (cursor < source.length) {
        const char = source[cursor];
        if (char === '\\') {
          const escape = source[cursor + 1];
          if (escape === 'u') {
            if (!/^[0-9a-fA-F]{4}$/u.test(source.slice(cursor + 2, cursor + 6))) return null;
            cursor += 6;
          } else if (/["\\/bfnrt]/u.test(escape ?? '')) cursor += 2;
          else return null;
          continue;
        }
        if (char === '"') {
          const raw = source.slice(at, cursor + 1);
          try { decoded = JSON.parse(raw); } catch { return null; }
          cursor += 1;
          break;
        }
        if (char.charCodeAt(0) <= 0x1f) return null;
        cursor += 1;
      }
      if (!decoded && source[cursor - 1] !== '"') return null;
      while (/\s/u.test(source[cursor] ?? '')) cursor += 1;
      return { kind: 'quoted', key: decoded, colon: source[cursor] === ':', valueAt: cursor };
    }
    if (!BARE_KEY_START.test(source[cursor] ?? '')) return null;
    const start = cursor;
    cursor += 1;
    while (BARE_KEY_PART.test(source[cursor] ?? '')) cursor += 1;
    const key = source.slice(start, cursor);
    if (source[cursor] === '"') cursor += 1;
    while (/\s/u.test(source[cursor] ?? '')) cursor += 1;
    return { kind: 'bare', key, colon: source[cursor] === ':', valueAt: cursor };
  };

  // A lookahead quote can be the real value end after a single literal quote.
  const isOuterStringEnd = (at, containerClose) => {
    let next = at + 1;
    while (/\s/u.test(source[next] ?? '')) next += 1;
    if (containerClose ? source[next] === containerClose : next === source.length) return true;
    if (source[next] !== ',') return false;
    next += 1;
    while (/\s/u.test(source[next] ?? '')) next += 1;
    if (source[next] === containerClose) return true;
    const token = inspectKey(next);
    if (containerClose === '}') return token?.colon === true;
    if (containerClose !== ']') return false;
    if (token?.kind === 'quoted') return [',', ']'].includes(source[token.valueAt]);
    if (source[next] === '{' || source[next] === '[') return true;
    const literal = ['true', 'false', 'null'].find(value => source.startsWith(value, next));
    let end;
    if (literal) end = next + literal.length;
    else {
      NUMBER.lastIndex = next;
      if (!NUMBER.exec(source)) return false;
      end = NUMBER.lastIndex;
    }
    while (/\s/u.test(source[end] ?? '')) end += 1;
    return [',', ']'].includes(source[end]);
  };

  const parseKey = () => {
    if (source[index] === '"') {
      const token = stringToken();
      return token ? { key: token.decoded } : null;
    }
    return bareKeyToken();
  };

  const parseValue = containerClose => {
    const char = source[index];
    if (char === '{') return parseObject();
    if (char === '[') return parseArray();
    if (char === '"') return stringToken({ value: true, containerClose });
    for (const literal of ['true', 'false', 'null']) {
      if (source.startsWith(literal, index)) {
        output += literal;
        index += literal.length;
        return { kind: 'literal' };
      }
    }
    NUMBER.lastIndex = index;
    const match = NUMBER.exec(source);
    if (match) {
      output += match[0];
      index = NUMBER.lastIndex;
      return { kind: 'number' };
    }
    return null;
  };

  function parseObject() {
    const keys = new Set();
    let ambiguousClose = false;
    output += '{';
    index += 1;
    whitespace();
    if (source[index] === '}') { output += '}'; index += 1; return { kind: 'object' }; }
    while (index < source.length) {
      const keyToken = parseKey();
      if (!keyToken) return null;
      if (keys.has(keyToken.key)) duplicateKey = true;
      keys.add(keyToken.key);
      const colonGap = whitespace();
      if (source[index] === ':') { output += ':'; index += 1; }
      else if (valueStart(source[index]) && (source[index] !== '"' || colonGap > 0)) { addOperation('insert-colon', index, ':'); output += ':'; }
      else return null;
      whitespace();
      const value = parseValue('}');
      if (!value) return null;
      const gap = whitespace();
      // 嵌套对象后还有同级字段时，删掉较早的闭括号可能改变字段归属。
      if (allowExtraArrayObjectClose && value.kind === 'object' && (value.ambiguousClose || source[index] === ',')) ambiguousClose = true;
      if (source[index] === '}') { output += '}'; index += 1; return { kind: 'object', ambiguousClose }; }
      if (source[index] === ',') {
        const commaAt = index;
        index += 1;
        const commaGapStart = index;
        while (/\s/u.test(source[index] ?? '')) index += 1;
        if (source[index] === '}') {
          addOperation('remove-trailing-comma', commaAt);
          output += source.slice(commaGapStart, index);
          output += '}';
          index += 1;
          return { kind: 'object' };
        }
        output += `,${source.slice(commaGapStart, index)}`;
        continue;
      }
      const nextKey = inspectKey(index);
      const nextCanHaveColon = nextKey && (nextKey.colon || valueStart(source[nextKey.valueAt]));
      const safeBoundary = nextKey && nextCanHaveColon && !(value.kind === 'string' && nextKey.kind === 'quoted')
        && (gap > 0 || value.kind === 'object' || value.kind === 'array');
      if (!safeBoundary) return null;
      addOperation('insert-comma', index, ',');
      output += ',';
    }
    return null;
  }

  function parseArray() {
    output += '[';
    index += 1;
    whitespace();
    if (source[index] === ']') { output += ']'; index += 1; return { kind: 'array' }; }
    while (index < source.length) {
      const value = parseValue(']');
      if (!value) return null;
      whitespace();
      if (allowExtraArrayObjectClose && source[index] === '}' && value.kind === 'object' && !value.ambiguousClose) {
        if (operations.length || !/^\}\s*(?:\]|,\s*\{)/u.test(source.slice(index))) return null;
        addOperation('remove-extra-array-object-close', index);
        index += 1;
        whitespace();
      }
      if (source[index] === ']') { output += ']'; index += 1; return { kind: 'array' }; }
      if (source[index] === ',') {
        const commaAt = index;
        index += 1;
        const commaGapStart = index;
        while (/\s/u.test(source[index] ?? '')) index += 1;
        if (source[index] === ']') {
          addOperation('remove-trailing-comma', commaAt);
          output += source.slice(commaGapStart, index);
          output += ']';
          index += 1;
          return { kind: 'array' };
        }
        output += `,${source.slice(commaGapStart, index)}`;
        continue;
      }
      const next = source[index];
      const safeBoundary = (value.kind === 'object' || value.kind === 'array') && (next === '{' || next === '[');
      if (!safeBoundary) return null;
      addOperation('insert-comma', index, ',');
      output += ',';
    }
    return null;
  }

  try {
    whitespace();
    const parsedRoot = parseValue();
    if (!parsedRoot) return null;
    whitespace();
    if (index !== source.length || requireOperations && !operations.length || duplicateKey) return null;
    if (operations[0]?.type === 'remove-extra-array-object-close' && operations.length !== 1) return null;
    let value;
    try { value = JSON.parse(output); } catch { return null; }
    return Object.freeze({ value, text: output, repaired: true, operations: Object.freeze(operations) });
  } catch { return null; }
}

export function parseJsonWithSymbolRepair(value, { finishReason, allowExtraArrayObjectClose = false } = {}) {
  const text = String(value ?? '').trim();
  try {
    return Object.freeze({ value: JSON.parse(text), text, repaired: false, operations: Object.freeze([]) });
  } catch { /* only a true stop may enter the symbol-only repair */ }
  if (normalizeFinishReason(finishReason) !== 'stop') return null;
  const scanned = scanner(text, { allowExtraArrayObjectClose });
  if (scanned) return scanned;
  // A quoted source excerpt may end with \" while its outer string quote is
  // missing. Insert only that quote, leaving the excerpt and all other bytes.
  let repaired = null;
  for (const match of text.matchAll(/\\"(?=[,}\]])/gu)) {
    const at = match.index + 2;
    let slashes = 1;
    while (text[match.index - slashes] === '\\') slashes += 1;
    if (slashes % 2 === 0) continue;
    const candidate = text.slice(0, at) + '"' + text.slice(at);
    try { JSON.parse(candidate); } catch { continue; }
    const inspected = scanner(candidate, { requireOperations: false });
    if (!inspected) continue;
    if (repaired) return null;
    repaired = Object.freeze({ value: inspected.value, text: candidate, repaired: true,
      operations: Object.freeze([Object.freeze({ type: 'insert-string-closing-quote', index: at, value: '"' })]) });
  }
  return repaired;
}

export function parseJsonWithSafeTrailingCommas(value) {
  const text = String(value ?? '').trim();
  try {
    return Object.freeze({ value: JSON.parse(text), text, repaired: false, operations: Object.freeze([]) });
  } catch { /* 只在字符串外修复尾逗号，其他符号不补。 */ }
  return scanner(text, { trailingCommasOnly: true });
}

export function repairJsonWithUniqueMissingObjectClose(value, {
  finishReason,
  allowArray = false,
  scanMiddle = false,
  normalizeCandidate,
  stableKey,
  rejectOnNullNormalization = false,
} = {}) {
  if (normalizeFinishReason(finishReason) !== 'stop') return null;
  const text = String(value ?? '').trim();
  const repairs = [];
  const equivalentRepairs = new Map();
  let rejectedCandidate = false;
  const start = scanMiddle ? 0 : Math.max(0, text.length - 64);
  const end = text.length;
  for (let index = start; index <= end; index += 1) {
    if (index < text.length && !/[}\]]/u.test(text[index])) continue;
    try {
      const candidate = `${text.slice(0, index)}}${text.slice(index)}`;
      const parsed = JSON.parse(candidate);
      const inspected = scanner(candidate, { requireOperations: false });
      if (!inspected || !parsed || typeof parsed !== 'object' || (!allowArray && Array.isArray(parsed))) continue;
      const normalized = normalizeCandidate ? normalizeCandidate(parsed) : parsed;
      if (!normalized || typeof normalized !== 'object') {
        if (normalizeCandidate && rejectOnNullNormalization) rejectedCandidate = true;
        continue;
      }
      if (normalizeCandidate) {
        const key = stableKey ? stableKey(normalized) : JSON.stringify(normalized);
        if (!equivalentRepairs.has(key)) equivalentRepairs.set(key, normalized);
      } else {
        repairs.push(normalized);
      }
    } catch { /* try the next mechanically possible insertion point */ }
  }
  if (normalizeCandidate) return !rejectedCandidate && equivalentRepairs.size === 1 ? equivalentRepairs.values().next().value : null;
  return repairs.length === 1 ? repairs[0] : null;
}
