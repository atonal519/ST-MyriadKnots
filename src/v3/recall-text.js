export const RECALL_FACT_SCOPE_HEADING = '【知情边界】';

export const RECALL_COMPACT_KNOWLEDGE_GUIDANCE = '作者资料按原描述及实际接收范围限定人物知情。';
export const RECALL_KNOWLEDGE_GUIDANCE = '资料供作者理解剧情。人物知情依已存表达者、接收者、实际观察及原描述范围。私下约定、传闻与推测保留原语义。';

// 先按程序写入的长度跳过原文块，再解析外层来源/时间/剧情线。
export function readManualArtifactBlocks(source, { preserveHeaders = false } = {}) {
  const header = /^(- (?:AI #[^\n]+：|\[旧事\] ))\[人工原文｜(\d+)字符\]\n/gmu;
  const blocks = new Map(), parts = [];
  let cursor = 0, match;
  while ((match = header.exec(source))) {
    const length = Number(match[2]), start = header.lastIndex, end = start + length;
    if (!Number.isSafeInteger(length) || length < 1 || end > source.length || end < source.length && source[end] !== '\n') return { valid: false, text: source, blocks };
    const token = `\u0000qqj-manual-${blocks.size}\u0000`;
    blocks.set(token, source.slice(start, end));
    parts.push(source.slice(cursor, match.index), preserveHeaders ? match[0] : match[1], token);
    cursor = end; header.lastIndex = end;
  }
  if (!blocks.size) return { valid: true, text: source, blocks };
  parts.push(source.slice(cursor));
  return { valid: true, text: parts.join(''), blocks };
}

// 人工变化的动作头由注入与楼内投影共用；正文仍按原状态格式输出。
export function manualCseChangePrefix(value) {
  const action = { add: '新增', update: '更新', refine: '调整', remove: '移除或清空' }[value.action];
  return typeof action === 'string' ? `- [变化] 主体：${value.subject} / ${value.layer}：人工${action}。` : null;
}

// Only skip locale conversion if the entire normalized string is invariant.
// Mixed text must be converted as a whole (e.g. contextual Greek sigma).
export function recallLower(text) {
  return /[^\x00-\x40\x5b-\x7f\u2000-\u206f\u3000-\u303f\u4e00-\u9fa5]/u.test(text)
    ? text.toLocaleLowerCase('zh-CN') : text;
}

// The host does not expose a local tokenizer here. This intentionally errs on
// the high side for CJK text and is stored as an estimate in the receipt/UI.
export function estimateRecallTokens(value) {
  const text = String(value ?? '');
  let total = 0, latinRun = 0;
  const flushLatin = () => { if (latinRun) { total += Math.ceil(latinRun / 4); latinRun = 0; } };
  for (let i = 0; i < text.length; i++) {
    const n = text.charCodeAt(i);
    if (n < 128) {
      if ((n >= 48 && n <= 57) || (n >= 65 && n <= 90) || (n >= 97 && n <= 122) || n === 95) {
        latinRun += 1;
        continue;
      }
      flushLatin();
      if (n !== 32 && (n < 9 || n > 13)) total += 0.5;
      continue;
    }
    flushLatin();
    if (n >= 0x4e00 && n <= 0x9fa5) { total += 1; continue; }
    const point = text.codePointAt(i);
    const character = point > 0xffff ? text.slice(i, i + 2) : text[i];
    if (point > 0xffff) i++;
    if (/\s/u.test(character)) continue;
    if (/^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]$/u.test(character)) total += 1;
    else total += 0.5;
  }
  flushLatin();
  return Math.ceil(total);
}

// 点名来源按千结的楼号显示，解析时从同一份选材记录找回内部序号。
export function requestedSourceLabel(line) {
  return /^\[来源 (第 [^｜\]\n]+ 楼(?:（[^｜\]\n]+）)?)(?:｜.*)?\]$/u.exec(line)?.[1];
}

export const MAX_RECALL_ITEM_TEXT = 4000;
export const MAX_RECEIPT_FLOORS = 256;
export const MAX_RAW_WITNESSES_PER_FLOOR = 12;
