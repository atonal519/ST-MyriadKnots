// 原始尖括号是故事文本。先占位，经过 Markdown（包括代码）解析后再恢复为字面字符。
function encodeLiteralAngles(text, converter) {
  let marker = '\uE000QQJANGLE\uE001';
  while (text.includes(marker)) marker += '\uE001';
  return converter.makeHtml(text.replaceAll('<', marker)).replaceAll(marker, '&lt;');
}

export function createQianyuMarkdownRenderer({ showdown, DOMPurify } = {}) {
  let converter;
  return text => {
    converter ??= new showdown.Converter({ tables: true, ghCodeBlocks: true, simpleLineBreaks: true });
    const html = encodeLiteralAngles(String(text ?? ''), converter);
    const fragment = DOMPurify.sanitize(html, {
      RETURN_DOM_FRAGMENT: true,
      ALLOWED_TAGS: ['p', 'br', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'strong', 'em', 'ul', 'ol', 'li', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'blockquote', 'code', 'pre', 'hr', 'a'],
      ALLOWED_ATTR: ['href', 'title', 'start'],
      ALLOW_DATA_ATTR: false,
      ALLOW_ARIA_ATTR: false,
      ALLOWED_URI_REGEXP: /^https?:\/\//i,
    });
    for (const link of fragment.querySelectorAll('a[href]')) {
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
    }
    return fragment;
  };
}
