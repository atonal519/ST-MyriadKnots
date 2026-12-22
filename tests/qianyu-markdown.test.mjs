import test from 'node:test';
import assert from 'node:assert/strict';
import { createQianyuMarkdownRenderer } from '../src/ui/qianyu-markdown.js';

test('千语 Markdown 将原始尖括号保留为字面文本，并将渲染结果交给独立白名单', () => {
  let parsed, rendered, config;
  const links = [{}];
  const fragment = { querySelectorAll: selector => selector === 'a[href]' ? links : [] };
  const render = createQianyuMarkdownRenderer({
    showdown: { Converter: class {
      constructor(options) { assert.equal(options.tables, true); }
      makeHtml(value) { parsed = value; return `<p>${value}</p>`; }
    } },
    DOMPurify: { sanitize(html, options) { rendered = html; config = options; return fragment; } },
  });
  const text = '<剧情标签> <img src="https://example.test/a"> `<柒>` <script>alert(1)</script>';
  assert.equal(render(text), fragment);
  assert.equal(parsed.includes('<'), false);
  assert.equal(rendered, `<p>${text.replaceAll('<', '&lt;')}</p>`);
  assert.equal(config.RETURN_DOM_FRAGMENT, true);
  assert.equal(config.ALLOW_DATA_ATTR, false);
  assert.equal(config.ALLOW_ARIA_ATTR, false);
  for (const tag of ['img', 'script', 'style', 'iframe', 'form', 'svg']) assert.equal(config.ALLOWED_TAGS.includes(tag), false);
  for (const attr of ['src', 'id', 'style', 'class', 'onclick', 'action']) assert.equal(config.ALLOWED_ATTR.includes(attr), false);
  assert.equal(config.ALLOWED_URI_REGEXP.test('https://example.test/'), true);
  for (const href of ['javascript:alert(1)', 'data:text/html,hi', '/api/private', '//example.test/']) assert.equal(config.ALLOWED_URI_REGEXP.test(href), false);
  assert.deepEqual(links, [{ target: '_blank', rel: 'noopener noreferrer' }]);
});
