import { createSettingsDrawer } from '../settings-drawer.js';

export function sameConnectionAddress(left, right) {
  const endpoint = value => String(value ?? '').trim().replace(/\/+$/u, '');
  return endpoint(left) === endpoint(right);
}

export function connectionKey(saved, url, input) {
  if (input.trim()) return input.trim();
  if (!sameConnectionAddress(saved.url, url)) throw new Error('更换 API 地址后，请填写对应的 API Key。');
  return saved.key || '';
}

export function createSettingsKit(documentRef = globalThis.document) {
  const element = (tag, className = '', text = '') => {
    const node = documentRef.createElement(tag);
    if (className) node.className = className;
    if (text !== '') node.textContent = text;
    return node;
  };
  const button = (text, className, action) => {
    const node = element('button', className, text);
    node.type = 'button';
    node.addEventListener('click', action);
    return node;
  };
  const field = (label, control) => {
    const node = element('label', 'settings-field');
    node.append(element('span', '', label), control);
    return node;
  };
  const appendOption = (select, value, text) => {
    const option = element('option', '', text);
    option.value = value;
    select.append(option);
    return option;
  };
  const subDrawer = ({ title, id = '', open = false, onToggle } = {}) =>
    createSettingsDrawer({ documentRef, title, id, open, level: 'sub', onToggle });
  return { element, button, field, appendOption, subDrawer };
}
