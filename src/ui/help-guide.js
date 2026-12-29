const GUIDE_TITLE = '千千结使用说明';

const GUIDE_SECTIONS = [
  {
    title: '快速上手', open: true,
    paragraphs: [
      '原生 SillyTavern/Luker 需安装 ST-BaiNiaoData 白鳥服务端插件，默认路径 plugins/ST-BaiNiaoData/index.mjs。检查 config.yaml 的 enableServerPlugins: true，然后完整重启酒馆。TauriTavern 2.2.0/2.4.0 直接使用原生存储，只安装千千结前端。',
      '打开聊天，到「设置 → 通用设置 → API 配置」设置模型、地址与 Key。分析用于双丝网，摘要用于逐楼摘要及千人、千窗整理，召回用于旧事选材及时间推演，千语需要支持工具调用的模型。摘要默认跟随分析，召回跟随摘要，千语跟随分析。',
      '检查「提示词与包裹符 → 包裹符」，默认保留 content，正文若在其他成对标签内，把其名称加入保留包裹符。',
      '新聊天正常对话，默认在下一条用户消息发出后开始记录上一条 AI 回复；刚出的回复可能显示等待。旧聊天到「设置 → 记忆管理」点「补齐缺失」。在千人选重要人物，在千结读摘要，USER 楼的召回卡查看本次实际选材。',
    ],
  },
  {
    title: '健康条怎么看',
    paragraphs: [
      '健康条显示当前阶段的进度、缺少摘要或状态的楼数及失败原因。刷新状态只读取并核对记录。暂停或刷新网页后的历史任务，需要手动继续。',
      '缺少摘要时先补齐；有正在运行的正文生成或记忆任务时，等待入口恢复可用。',
    ],
  },
  {
    title: '千人',
    paragraphs: [
      '多端同步时建议统一版本。在「更多人物」点「新建人物」，填写能区分身份的主名。若主名曾误作另一人的别名，请在原人物资料中去掉误称，保留其他别名，再核对有关楼层。',
      '「更多人物」可搜索姓名、原名、别名，选择重要人物及调整顺序。明确的单楼临时人物默认收起，可展开或搜索。',
      '新选择且资料为空的重要人物，会在空闲时调用摘要 API 首次整理。已有档案可主动重新整理或编辑，人工字段及明确清空优先。资料根据已存事实、原文出处和允许的世界书填写。',
      '人物菜单支持上传头像、安装柏宝绘后生成头像、合并及删除人物。合并承接双方来源和状态，核对保留哪份档案及头像；删除移除当前人物资料及候选。',
    ],
  },
  {
    title: '千结',
    paragraphs: [
      '按 AI 楼查看、提取、重新提取或编辑摘要。未登记的 AI 楼可以幽灵按钮标为不计入，恢复后可补记。摘要每页最多50楼，可上一页、下一页或输入页码跳转，搜索命中会定位到原摘要页。',
      '编辑摘要时可展开关键原文，指定载体、内容及知情人物。召回选中时携带相关原文，人工修订保留。修改摘要不自动重算其他楼和 CSE。',
      '「近期事项」查看身体状态、周期及约定期限，关键词只概括事项类型与宽泛主题，推测状态另列。可新增、编辑、完成、停止或恢复追踪。',
      '开启时间推演后可补查历史，使用召回 API。时间字段、历法和推测按明确来源保存。',
    ],
  },
  {
    title: '双丝网、CSE 与召回',
    paragraphs: [
      '双丝网按人物查看长期与当前状态、双向关系及分析记录，可人工修订。私密感受、已表达内容与实际知情范围分别记录。',
      '正文生成前召回按本轮话题、历史事实及人物状态选材。近期正文已覆盖时可跳过模型选材，正常召回数量可为0。重生成同一 USER 楼会复用仍有效的回执。',
      '点名召回时，在本轮输入里写「#54」或「第54楼」，优先回顾千结同号的记忆。合并楼可照抄卡片上的「第 40–58 楼」。',
      '点 USER 楼的召回卡或「最近召回」查看实际使用的旧事、人物和物品。楼内记忆与召回卡可独立关闭。',
    ],
  },
  {
    title: '千事',
    paragraphs: [
      '按已存来源查看事件、涉及人物、涉及物品、待办和进展，可搜索或编辑。新增待办可开始跟进，完成或停止跟进后仍保留事件历史。',
      '千事随摘要提取，旧楼可主动补齐，按需整理有明确关联的事项。已绑定人物的称呼使用登记别名。',
      '千结和千事都支持「替换」。搜索旧词，填入新词，点「全部替换」核对数量。留空会删除匹配文字。操作覆盖当前页签的全部分页，聊天正文保持原样。',
    ],
  },
  {
    title: '千窗：地点与地图',
    paragraphs: [
      '查看当前地点、上级地图、场所及房间，编辑所属关系或添加子地点；缺少明确归属的地点可在地图外地点中搜索。内置24张通用图及真实城市底图。',
      '「初始化」根据允许读取的世界书补入地点；「整理」校对现有地点的来源、归属与重复档案。各自有可处理材料时调用一次摘要 API，不需要先补完逐楼摘要。',
      '第一次进入千窗才读取地图视图和图库目录。内置图片优先本地读取，外链新增图片按需联网；整理及人工修订保留，剧情位置按本聊天记忆显示。',
    ],
  },
  {
    title: '千语与回声',
    paragraphs: [
      '可请千语新建独立人物，并指定要核查的楼层和误归内容。若建档草案列出续查范围，确认后千语会再次调用模型，核对参与者、传话、事项或双丝网状态的主体和对象。后续更正另行确认。',
      '回声默认关闭，在「设置 → 记忆设置」开启。正文少量下划线可点开浮窗看旧楼原句、上下文或已确认伏笔线的经过。开启后新楼完成摘要会自动匹配旧线索，有合适旧句才标记，不必逐楼让千语整理。人工确认的线索与自动配对分别管理。自动回声无需额外模型请求。',
      '千语支持自然语言查档与纠错。例如「梳理目前的关键伏笔，找到起点和后续进展」或「这两楼并非同一把钥匙，请纠正回声」。长档会分批调查，实际覆盖范围以报告为准，可继续追问。',
      '展开千语草案核对楼号、原文与修改内容，再一次确认保存。人工确认的回声链优先，误关联可由千语排除。确认前只形成草案；清空千语对话或关闭回声会保留已确认链。千语调查和工具调用会使用配置的模型。',
      '在「设置 → 通用设置 → 提示词与包裹符 → 千语」编辑自定义人格。与构画「间」共用文本，即使未安装构画也可保存。千语始终读取自定义文本，留空使用默认语气；{{user}}、{{char}} 会替换成当前显示名称。保存后供后续请求使用。',
    ],
  },
  {
    title: '设置',
    paragraphs: [
      'API 预设选中后生效，编辑时注意实际跟随的预设，保存可更新它，另存可建立独立预设。连接测试、获取模型和模型任务会发起请求。',
      '外观可跟随酒馆、手动选日间或夜间，并调整字号。记忆设置中的自动隐藏默认开启，按保留 AI 楼数隐藏已记忆旧楼；正文仍保留。',
      '时间推演默认关闭，开启后用召回 API 独立处理期限、周期及身体状态。历法可跟随构画「轴」，已有构画「刻度」时按界面确认注入选择。',
      '向量配置默认关闭，选择开启、填写独立 embedding API 后手动建立索引，建立和重建均会有 API 请求。IndexedDB 缓存适用核心记录与向量，改后刷新生效。',
      '改过正文后，可在「向量配置」点「全部重建」。已记忆且能对应到正文的楼层会重新请求向量 API，可能产生费用。成功后才换用新索引，取消或失败后再次重建会从头开始。',
      '世界书排除按整本书，与构画共用。包裹符中设置保留包裹符和清洗包裹符。修改清洗规则后刷新状态，再按实际提示补齐。',
    ],
  },
  {
    title: '记忆管理',
    paragraphs: [
      '「补齐缺失 / 继续补齐」保留原结果，处理未完成楼。「人物状态重构」保存摘要，重新计算 CSE 并覆盖人工状态纠正。「完全重构」普通聊天清除现有记忆及前情后重建，合并聊天保留归档历史、千人资料与前情，只重做当前部分。',
      '「删除当前聊天记忆」清除当前聊天千千结记录，保留聊天正文、前情及全局配置。前情可粘贴大摘要原样保存，召回时按话题选取。',
      '换设备到「设置 → 记忆设置 → 存储管理」最下方导入导出。分别导出聊天 JSONL 和记忆包；新设备导入并打开对应聊天，再预览和确认记忆包。普通 JSON 包上限64 MiB，更大档案使用自动导出大记忆包。单文件 .qqj-memory 直接导入；分卷需选择清单和所有原名卷文件。',
      '包内包含已存记忆、人工修订、头像、向量及确认的回声链，API Key 与全局配置另行设置。存储管理可刷新统计、清理未被引用的旧版本；回收站保留30天。',
    ],
  },
  {
    title: '排障手册',
    paragraphs: [
      '摘要和分析失败可按预设重试次数处理。看失败楼和健康条，确认 API 配置。历史任务有待补范围时使用继续补齐；完整重构会清除记忆，请先核对具体故障。',
      '白鳥健康地址 /api/plugins/st-bainiaodata/v1/health 出现404，核对后端安装目录、服务端插件配置、重启和启动日志；模型端404检查 API 地址和模型名。',
      '摘要缺正文时确认保留包裹符和清洗包裹符；修改后刷新状态。召回为空时看最近召回的实际选材及状态。',
      '「记忆管理 → 详细诊断」可查看阶段、失败原因、后端请求耗时和次数。求助时提供版本、宿主类型、操作步骤及诊断，发送前遮盖密钥、Cookie 和私人正文。项目完整手册：https://github.com/atonal519/ST-MyriadKnots/blob/main/docs/troubleshooting.md',
    ],
  },
];

function element(documentRef, tag, className = '', copy = '') {
  const node = documentRef.createElement(tag);
  if (className) node.className = className;
  if (copy) node.textContent = copy;
  return node;
}

export function createHelpGuideContent(documentRef = globalThis.document) {
  const guide = element(documentRef, 'div', 'qqj-help-guide');
  const search = element(documentRef, 'div', 'qqj-help-search');
  const input = element(documentRef, 'input', 'sp-dialog-input');
  input.type = 'search'; input.placeholder = '搜索全部教程'; input.setAttribute('aria-label', '搜索全部教程');
  const clear = element(documentRef, 'button', 'sp-dialog-button sp-dialog-button-secondary', '清空');
  clear.type = 'button'; clear.hidden = true;
  search.append(input, clear);
  const results = element(documentRef, 'div', 'qqj-help-results');
  results.hidden = true;
  const browse = element(documentRef, 'div', 'qqj-help-sections');
  browse.append(element(documentRef, 'p', 'qqj-help-guide-intro', '第一次使用可先看“快速上手”，其余内容按需展开。'));
  guide.append(search, results, browse);

  const sections = [], entries = [];
  GUIDE_SECTIONS.forEach(section => {
    const details = element(documentRef, 'details', 'qqj-help-section');
    details.open = section.open === true;
    const summary = element(documentRef, 'summary', 'qqj-help-section-summary', section.title);
    details.append(summary); sections.push(details);
    const addEntry = (target, text) => entries.push({ details, summary, title: section.title, target, text });
    addEntry(summary, section.title);
    const body = element(documentRef, 'div', 'qqj-help-section-body');
    const addParagraph = (parent, tag, copy) => {
      const node = element(documentRef, tag, '', copy);
      node.setAttribute('tabindex', '-1');
      parent.append(node); addEntry(node, copy);
    };
    section.paragraphs.forEach(copy => addParagraph(body, 'p', copy));
    if (section.items?.length) {
      const list = element(documentRef, 'ul', 'qqj-help-list');
      section.items.forEach(copy => addParagraph(list, 'li', copy));
      body.append(list);
    }
    details.append(body); browse.append(details);
  });

  let original = null, activeTarget = null;
  const scroller = () => guide.closest?.('.sp-dialog-custom');
  const clearTarget = () => {
    activeTarget?.classList.toggle('qqj-help-target', false);
    activeTarget = null;
  };
  function jumpTo(entry) {
    clearTarget();
    browse.hidden = false;
    entry.details.open = true;
    activeTarget = entry.target;
    activeTarget.classList.toggle('qqj-help-target', true);
    activeTarget.focus?.({ preventScroll: true });
    const scroll = scroller();
    if (scroll) scroll.scrollTop += activeTarget.getBoundingClientRect().top - scroll.getBoundingClientRect().top - search.getBoundingClientRect().height;
    else activeTarget.scrollIntoView?.({ block: 'start', inline: 'nearest' });
  }
  function renderSearch() {
    const query = input.value.trim().toLocaleLowerCase();
    clearTarget();
    clear.hidden = !query;
    if (!query) {
      results.replaceChildren();
      results.hidden = true; browse.hidden = false;
      if (original) {
        sections.forEach((section, index) => { section.open = original.open[index]; });
        const scroll = scroller();
        if (scroll) scroll.scrollTop = original.scrollTop;
        original = null;
      }
      return;
    }
    if (!original) original = { open: sections.map(section => section.open), scrollTop: scroller()?.scrollTop ?? 0 };
    const matches = entries.filter(entry => entry.text.toLocaleLowerCase().includes(query));
    results.hidden = false; browse.hidden = true;
    const status = element(documentRef, 'p', 'qqj-help-search-status', matches.length ? `找到 ${matches.length} 处` : '未找到相关内容');
    status.setAttribute('role', 'status');
    results.replaceChildren(status);
    for (const entry of matches) {
      const button = element(documentRef, 'button', 'qqj-help-search-result');
      button.type = 'button';
      button.append(element(documentRef, 'strong', '', entry.title));
      if (entry.target !== entry.summary) button.append(element(documentRef, 'span', '', entry.text));
      button.addEventListener('click', () => jumpTo(entry));
      results.append(button);
    }
    const scroll = scroller();
    if (scroll) scroll.scrollTop = 0;
  }
  input.addEventListener('input', renderSearch);
  clear.addEventListener('click', () => { input.value = ''; renderSearch(); input.focus?.({ preventScroll: true }); });
  return guide;
}

export function openHelpGuide({ documentRef = globalThis.document, customImpl } = {}) {
  if (typeof customImpl !== 'function') return Promise.resolve(false);
  return Promise.resolve(customImpl({
    title: GUIDE_TITLE,
    content: createHelpGuideContent(documentRef),
    confirmText: '关闭',
    cancelText: '',
    submit: () => true,
  }));
}
