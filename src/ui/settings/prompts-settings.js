import { createSettingsKit } from './kit.js';
import { normalizeWrapperRules } from '../../shared-body-wrappers.js';
import { DEFAULT_MYKNOTS_STORY_CLOCK_PROMPT } from '../../story-clock.js';
import { DEFAULT_EXTRACTOR_GUIDANCE } from '../../v3/extractor.js';
import { DEFAULT_CSE_GUIDANCE } from '../../v3/cse-engine.js';
import { DEFAULT_PROFILE_GUIDANCE } from '../../v3/people-workspace.js';
import { BASE_PROCESSING_PROMPT } from '../../internal-processing-prompt.js';
import { DEFAULT_AVATAR_PROMPT } from '../../avatar-generation.js';

// 输入框兼容粘贴的成对标签；共享区仍写入各插件都能读取的标签名或字面规则。
function parseWrapperInput(value) {
  if (!value.trim()) return '';
  const rules = new Set();
  for (const item of value.split(/[,，\n]/u)) {
    const parts = item.includes('...') ? [item] : item.split('、');
    for (const part of parts) {
      const rule = part.trim();
      if (!rule) continue;
      const pair = /^<([^<>]+)>\s*…?\s*<\/\1>$/iu.exec(rule);
      const [normalized] = normalizeWrapperRules(pair?.[1] ?? rule);
      if (!normalized) return null;
      rules.add(normalized);
    }
  }
  return rules.size ? [...rules].join(',') : null;
}

// 长提示词在草稿弹窗内编辑，保存时一次写入；短设置仍即时生效。
export function createPromptsSettings({ settings, documentRef = globalThis.document, open = false, onToggle, onStoryClockChange, customImpl = null, subscribeSettingsChange = null } = {}) {
  const { element, button, field, subDrawer } = createSettingsKit(documentRef);
  const { drawer, body } = subDrawer({ title: '提示词与包裹符', id: 'qqj-settings-prompts', open, onToggle });
  body.className += ' settings-drawer-list';
  const { drawer: wrapperDrawer, body: wrapperBody } = subDrawer({ title: '包裹符', id: 'qqj-settings-wrappers' });
  const current = settings.get();

  const storyClockEnabled = element('input'); storyClockEnabled.type = 'checkbox'; storyClockEnabled.checked = current.storyClockEnabled !== false;
  const storyClockReferenceTags = element('input', 'settings-input'); storyClockReferenceTags.value = current.storyClockReferenceTags ?? ''; storyClockReferenceTags.placeholder = '填写成对标签名（可选）';
  const storyClockStatus = element('p', 'settings-result', onStoryClockChange?.({ readOnly: true })?.label ?? '时间戳状态会在下一次正文生成前刷新。');
  storyClockStatus.id = 'qqj-story-clock-status';
  const { drawer: storyClockDrawer, body: storyClockBody } = subDrawer({ title: '时间戳提示词', id: 'qqj-settings-story-clock' });
  const { drawer: processingDrawer, body: processingBody } = subDrawer({ title: '破限提示词', id: 'qqj-settings-processing-prompt' });
  const { drawer: summaryDrawer, body: summaryBody } = subDrawer({ title: '摘要内容指导', id: 'qqj-settings-summary-prompt' });
  const { drawer: cseDrawer, body: cseBody } = subDrawer({ title: 'CSE 内容指导', id: 'qqj-settings-cse-prompt' });
  const { drawer: profileDrawer, body: profileBody } = subDrawer({ title: '人物资料内容指导', id: 'qqj-settings-profile-prompt' });
  const { drawer: qianyuDrawer, body: qianyuBody } = subDrawer({ title: '千语', id: 'qqj-settings-qianyu-persona' });
  const { drawer: avatarDrawer, body: avatarBody } = subDrawer({ title: '头像生图提示词', id: 'qqj-settings-avatar-prompt' });

  wrapperBody.append(element('p', 'settings-hint', '白鳥系列插件全部共享'),
    element('p', 'settings-hint', '多个标签名用逗号分隔，如 content,orange。编辑结束后自动保存。'));
  function addWrapperField(key, title, placeholder) {
    const input = element('input', 'settings-input');
    input.placeholder = placeholder;
    const error = element('p', 'settings-result error');
    error.id = `qqj-wrapper-${key}-error`;
    error.setAttribute('role', 'status');
    input.setAttribute('aria-describedby', error.id);
    let lastValue = settings.wrappers()[key];
    let editing = false;
    input.value = lastValue;
    const save = async () => {
      if (!editing && input.value === lastValue) return;
      editing = false;
      const draft = input.value;
      lastValue = draft;
      const value = parseWrapperInput(draft);
      input.setAttribute('aria-invalid', String(value === null));
      error.textContent = value === null ? '有未识别的包裹符，请检查标签名和分隔符。' : '';
      if (value === null || value === settings.wrappers()[key]) return;
      try {
        await settings.updateWrappers({ [key]: value }, { observeSaveFailure: true });
      } catch {
        if (input.value === draft) error.textContent = '保存失败，请修改后重试或按回车重新保存。';
      }
    };
    // 宿主保存回显时保留焦点中的原始拼写和待更正的草稿。
    const refresh = () => {
      if (editing || error.textContent || documentRef.activeElement === input || input.matches?.(':focus')) return;
      lastValue = settings.wrappers()[key];
      input.value = lastValue;
    };
    input.addEventListener('input', event => {
      editing = true;
      error.textContent = '';
      input.setAttribute('aria-invalid', 'false');
      // 换词期间可能短暂清空，逐字编辑结束后再把完整规则写入共享区。
      if (event.isComposing || event.inputType === 'insertText' || event.inputType?.startsWith('delete')) return;
      return save();
    });
    input.addEventListener('compositionend', save);
    input.addEventListener('change', save);
    input.addEventListener('keydown', event => {
      if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      editing = true;
      return save();
    });
    input.addEventListener('blur', () => { if (editing) save(); refresh(); });
    wrapperBody.append(field(title, input), error);
    return { refresh, dispose: () => { if (editing) save(); } };
  }
  const keep = addWrapperField('keepTags', '保留包裹符', '未设置保留标签');
  const extra = addWrapperField('extraTags', '清洗包裹符', '如：think, reasoning, [[...]]');
  const refreshWrappers = () => { keep.refresh(); extra.refresh(); };
  const releaseSettings = subscribeSettingsChange?.(refreshWrappers);
  const refreshClock = () => {
    const result = onStoryClockChange?.() ?? null;
    storyClockStatus.textContent = result?.label ?? '时间戳状态会在下一次正文生成前刷新。';
  };
  storyClockEnabled.addEventListener('change', () => { settings.update({ storyClockEnabled: storyClockEnabled.checked }); refreshClock(); });
  storyClockReferenceTags.addEventListener('change', () => settings.update({ storyClockReferenceTags: storyClockReferenceTags.value }));
  const promptDialog = (title, value, defaultText, onSave) => {
    if (typeof customImpl !== 'function') return;
    const panel = element('section', 'qqj-editor-dialog qqj-prompt-editor');
    panel.append(element('p', 'qqj-editor-intro', '修改内容仅在保存后生效，取消不会更改当前提示词。'));
    const group = element('section', 'qqj-editor-group');
    const heading = element('h3', '', title);
    const input = element('textarea', 'settings-input qqj-editor-textarea');
    input.setAttribute('aria-label', title);
    input.value = value; input.placeholder = '留空使用内置默认'; input.rows = 12;
    if (defaultText) heading.append(button('载入内置默认', 'qqj-prompt-load-default', () => { input.value = defaultText; }));
    group.append(heading, input); panel.append(group);
    void customImpl({
      title: `编辑${title}`, content: panel, confirmText: '保存', cancelText: '取消',
      leadingAction: { label: '恢复默认', onClick: () => { input.value = ''; } },
      submit: async () => { await onSave(input.value); return true; },
    });
  };
  const promptButton = (bodyNode, title, readValue, defaultText, onSave) => {
    bodyNode.append(button(`编辑${title}`, 'secondary-action', () => promptDialog(title, readValue(), defaultText, onSave)));
  };
  const clockToggle = element('label', 'setting-switch'); clockToggle.append(storyClockEnabled, element('span', '', '启用正文时间戳'));
  storyClockBody.append(
    clockToggle,
    storyClockStatus,
    element('p', 'settings-hint', '默认 QQJ-start/end，也兼容 SDC 和旧 myknots 格式。自定义文本原样发送，请保留成对 start/end 及 date、weekday、time 字段。'),
    field('正文时间参考标签', storyClockReferenceTags),
    element('p', 'settings-hint', '额外时间标签名用逗号或换行分隔，留空关闭。标准时间戳优先；补读故事时间，不改变正文清洗，也不受生成开关影响。'),
    element('p', 'settings-hint', '完整提示词在弹窗中编辑；保存后生效。'),
    button('编辑时间戳提示词', 'secondary-action', () => promptDialog('时间戳提示词', settings.get().storyClockPrompt ?? '', DEFAULT_MYKNOTS_STORY_CLOCK_PROMPT, async value => { settings.update({ storyClockPrompt: value }); refreshClock(); })),
  );

  const promptEditor = ({ body: editorBody, key, defaultText, label, readValue = () => settings.get()[key] ?? '', hint = '这里只改内容要求；输出结构、人物绑定和信息范围由程序维护。恢复默认会使用内置文本。' }) => {
    editorBody.append(element('p', 'settings-hint', hint));
    promptButton(editorBody, label, readValue, defaultText, async text => settings.update({ [key]: text }));
  };
  promptEditor({ body: processingBody, key: 'processingPrompt', readValue: settings.processingPrompt, defaultText: BASE_PROCESSING_PROMPT, label: '破限提示词', hint: '白鳥系列文字模型请求共用，保存后供下一次请求使用；留空使用内置默认；恢复默认清空草稿，保存后生效。' });
  promptEditor({ body: summaryBody, key: 'summaryPrompt', defaultText: DEFAULT_EXTRACTOR_GUIDANCE, label: '摘要内容指导' });
  promptEditor({ body: cseBody, key: 'csePrompt', defaultText: DEFAULT_CSE_GUIDANCE, label: 'CSE 内容指导' });
  promptEditor({ body: profileBody, key: 'profilePrompt', defaultText: DEFAULT_PROFILE_GUIDANCE, label: '人物资料内容指导' });
  promptEditor({ body: qianyuBody, key: 'qianyuPersona', readValue: settings.qianyuPersona, defaultText: '', label: '千语人格', hint: '与构画「间」共用自定义人格文本，保存会同步修改两边的自定义内容，供后续千语请求使用。构画角色模式沿用自身设置；千语始终读取此处文本。留空各自使用默认语气，支持 {{user}}、{{char}}。' });
  promptEditor({ body: avatarBody, key: 'avatarPrompt', defaultText: DEFAULT_AVATAR_PROMPT, label: '头像生图提示词', hint: '单人头像构图，人物外貌来自柏宝绘角色库。保存后供后续生成使用；留空使用默认。' });

  body.append(
    wrapperDrawer,
    storyClockDrawer,
    processingDrawer,
    summaryDrawer,
    cseDrawer,
    profileDrawer,
    qianyuDrawer,
    avatarDrawer,
  );
  return { node: drawer, dispose() { releaseSettings?.(); keep.dispose(); extra.dispose(); } };
}
