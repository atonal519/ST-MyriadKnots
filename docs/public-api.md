# 千千结公开读取 API

千千结在 SillyTavern 主页面提供一个版本化的只读全局桥：

```js
const bridge = globalThis.qqj_v3_public_bridge_v1;
```

它只读取当前聊天。调用方不能通过该桥切换聊天、修改记忆、启动摘要或人物状态分析。`readContext` 可复用既有只读 `inspect` 装载已存正式数据，不生成、补齐或写入资料。

界面中的调用说明和复制示例位于“设置 → 教程与配置文件 → API 接口”。

## 方法

### `getStatus()`

同步返回桥和当前聊天身份的状态。`status: 'ready'` 只表示千千结已启用且当前聊天身份可用，不表示摘要、CSE 和人物档案已经全部加载。

```js
const status = bridge.getStatus();
```

可能的主要结果：

- `ready`：可调用其他读取方法，并带有 `identity`。
- `disabled`：千千结当前已关闭。
- `not-ready`：当前聊天身份仍未准备好。

### `readMemory()`

异步读取适合放进提示词的千千结记忆文本。它保留原有接口和返回格式，可能需要读取后端。

```js
const result = await bridge.readMemory();
if (result.status === 'ready') {
  console.log(result.text);
}
```

### `getPromptSnapshot()`

同步读取当前聊天最近一次由千千结准备并成功注册过的记忆材料，不发网络请求、不调用模型，也不重新选材。

```js
const promptSnapshot = bridge.getPromptSnapshot();

if (promptSnapshot.status === 'ready') {
  const recallText = promptSnapshot.recall.text;
  const prequelText = promptSnapshot.prequel.text;
}
```

成功或空结果的 `scope` 固定为 `latest-prepared`，并只含当前聊天身份、普通召回 `recall.text` 和前情 `prequel.text`。接口不附全量摘要、CSE、人物档案等底层结构；已选中的人物状态信息仍会包含在 `recall.text` 中。它不含时间戳格式指令、世界书、角色卡、其他插件材料或宿主的完整模型请求。这里的文本表示千千结最近一次准备并注册过的记忆材料；宿主后续的宏替换、裁剪和最终组装不在此接口保证范围内，也不表示模型已经实际消费。

同一轮生成尚未发出正文请求时读取，调用方仍须等千千结的生成拦截器完成；千千结当前 `loading_order` 为 `999`。正文生成结束后可以直接读取刚才那轮最近一次准备好的材料，此时宿主提示词槽已经清空，但轻量快照会继续保留。下一轮拦截一开始、生成停止、插件关闭、切换聊天、材料失效或手动清理时会清空这份快照，不会把更早一轮材料带入新任务。插件关闭时返回 `disabled`，当前聊天身份尚未准备好时返回 `not-ready`；身份可用但没有最近一次已准备材料时返回 `empty`。仍在选材、以及仅从历史回执恢复界面状态时同样没有材料。

不要把 `getSnapshot()` 的四项结构化内容整体序列化来代替这个接口；`getSnapshot()` 适合查询当前已加载的档案结构。

### `getSnapshot()`

同步读取当前已经加载在千千结内存里的结构化快照，不发网络请求，不调用模型，不刷新或重算任何数据。

```js
const snapshot = bridge.getSnapshot();

if (snapshot.status === 'ready') {
  const summaries = snapshot.memory.floors;
  const currentStates = snapshot.cse.currentSubjects;
  const cseHistory = snapshot.cse.floors;
  const people = snapshot.people.items;
}
```

每次返回的都是独立深复制。调用方修改其中的数组、人物档案或 CSE 条目，不会修改千千结内部状态。

### `getReadiness({ afterMessageIndex = -1 } = {})`

同步读取当前已加载的正式就绪范围，不读后端、不调用模型、不复制完整记忆、CSE或人物档案。返回当前`identity`、`status`、`readyThroughMessageIndex`和首个尚未就绪的`pendingMessageIndex`；无就绪楼时上界为`null`。楼号均为宿主0基`messageIndex`，不是AI独立序号`assistantSeq`。

`afterMessageIndex`指定调用方已处理的位置，只检查其后已登记的楼。摘要须为正式active记录，其CSE须为有已存deltaId的`ready`或`noChange`；明确排除的楼无须等待，冻结楼沿runtime的`archived`语义处理。聚合摘要按`sourceMessageIndexes`覆盖多楼，不要求每AI各存一条摘要，也不要求assistantSeq连续。较晚楼尚未完成时保留此前可用上界；人物工作区或其他任务忙碌不影响已保存资料。

`status: 'ready'`表示当前范围可以检查，上界仍可能为空。身份未就绪、内存未加载或失败时返回`not-ready`或`error`；插件关闭返回`disabled`。调用方须用`identity.qqjChatId`对齐自己正在处理的聊天，且只读取上界内正文。

### `subscribeReadiness(listener)`

复用memory runtime现有通知，向监听器传入上述不含正文的轻量进度；不轮询，不重新读取或复制完整快照。订阅本身不立即调用监听器，需要当前进度时调用`getReadiness()`。返回unsubscribe函数；各监听器异常隔离，最后一个监听器移除时释放runtime订阅。

```js
const stop = bridge.subscribeReadiness(progress => {
  if (progress.status === 'ready') {
    const current = bridge.getReadiness({ afterMessageIndex: processedIndex });
    // 对齐current.identity.qqjChatId，再消费current.readyThroughMessageIndex以内的正文。
  }
});
// 消费者卸载时调用stop()；桥晚加载或替换时可沿正常宿主事件重新订阅。
```

### `getStudioRewriteBlocker({ chat, messageId, message })`

Studio 在 TauriTavern 中准备自动重写或回填成稿前，可以同步调用此方法。传入宿主当前的 `chat` 数组、助手回复的原始索引，以及该位置的消息对象。返回空字符串表示可以继续，非空字符串可用作排队面板的等待说明。

千千结空闲时放行。拉取模型、测试连接、千语查档和拟草案、生成头像预览也可并行。摘要、人物状态、时间推演和千人整理必须都在等待各自的模型响应，且同属当前聊天，所有输入楼和确认其稳定的依据都早于重写目标。时间推演还会核对关联事项，千人整理会同时核对取材和发出请求时的人物目录。准备、校验、保存、千语确认写入或来源不明时需等待。

Studio 收到响应后应在回填前再次检查。此方法只读取当前任务阶段和已捕获的范围，不扫描聊天正文或发起存储请求。

### `readStudioRewriteRecall({ chat, messageId, message })`

Studio 可用相同参数异步读取本轮的冻结召回，应用当前人工修改后返回 `{ recallText, prequelText, depth }`。读取沿用原选材，缺少可用回执时返回 `null`。

### `getPeopleSnapshot()`

同步读取当前已经加载的人物工作区投影，不读取完整记忆图，也不触发摘要或人物分析。

```js
const result = bridge.getPeopleSnapshot();
if (result.status === 'ready' && result.people.status === 'ready') {
  const people = result.people.items;
}
```

顶层返回 `status`、`identity` 和 `people`。`people` 沿用 `getSnapshot().people` 的结构和人物合并结果。人物工作区尚未加载时，其分区为 `not-ready`；读取失败时顶层为 `error`。

人物条目在身份目录已标注时带有 `nameKind`，取值为 `temporary`（临时称呼）、`stable`（稳定称呼）或 `named`（正式姓名）。当前主角卡对应人物可带 `mainCharacter: true`。旧档或未判定条目可以缺省。

人物可带独立的 `identityBrief` 和 `identityBriefSource`，不改变 `profiled`。出处包含胜出实体修订 `entityRecordId`、已知 `sourceFloorId`、`origin` 及逐条稳定身份 `facts`；新保存条目的 `evidence` 保留本次已定位原句和必要来源，世界书定位仅在当时记录过时提供，不附整份材料。旧简介标记 `legacy: true`、`facts: []`，表示未记录引文，不从当前世界书补造。简介是作者侧 AI 记忆，不证明人物在场或知情；完整 `profile` 的人工字段（含明确清空）优先，不可用简介补回。`people.revision` 仍只是人物工作区版本，不是全部简介的版本。

### `getPeopleAvatars(entityIds)`

按稳定 `entityId` 批量读取当前已加载人物工作区里的头像，不读取完整记忆图、不刷新人物资料，也不调用后端或模型。此方法只返回请求的人物 ID，不会把头像加入 `getPeopleSnapshot()` 或 `getSnapshot()`。

```js
const result = bridge.getPeopleAvatars(['entity-id-1', 'entity-id-2']);
if (result.status === 'ready') {
  const avatar = result.avatarsByEntityId['entity-id-1']; // data URL 或 null
}
```

结果包含 `status`、`identity`（身份已准备时）和 `avatarsByEntityId`。已加载人物有头像时返回原 data URL；没有头像、未匹配的 ID 返回 `null`。重复 ID 会合并，空数组返回空映射；非字符串和空字符串 ID 会忽略。若人物工作区尚未加载，返回 `not-ready` 和请求 ID 对应的空值映射；插件关闭时返回 `disabled`。调用方应先检查 `status`，不要把尚未加载时的 `null` 当作人物没有头像。

### `readWorldInfo()`

按需读取当前宿主已关联、且没有被千千结整本排除的世界书条目。此方法只用于用户显式发起的角色识别，不应放进每轮对话读取。

```js
const result = await bridge.readWorldInfo();
if (result.status === 'ready') {
  const entries = result.worldbook;
}
```

条目保留原文，并包含稳定的 `uid`、`comment`、`keys`、`content`、`constant` 和 `position` 字段。千千结关闭、身份尚未准备、暂不支持、没有条目和读取失败会分别返回状态；调用方不应把 `empty` 当作读取错误。

### `readContext({ query, focusQuery, entityIds, participantNames, maxCharacters, maxSummaries, summaryCharacters, recentSummaries })`

为指定人物按当前话题挑选档案、CSE 和有效 FloorMemory。完整正式快照已就绪时直接读取；尚未装载时等待一次既有只读 `inspect`（复用正在进行的装载），完成后重核身份与快照归属。它不调用模型、不返回宿主聊天正文、不生成或补齐资料、不写入存档，也不准备摘要或向量索引。

```js
const result = await bridge.readContext({
  query: '钟楼、旧地图和守门约定',
  focusQuery: '守门约定何时到期',
  entityIds: ['稳定人物标识'],
  participantNames: ['已存人物名或别名'],
  maxCharacters: 12000,
  maxSummaries: 20,
  summaryCharacters: 8000,
  recentSummaries: 3,
});
```

参数均可省略；不传新增参数时沿原有预算和选材方式。

| 参数 | 默认值 | 含义 |
| --- | --- | --- |
| `query` | `''` | 本次话题，最多取前8000字符参与本地排序。 |
| `focusQuery` | `''` | 本次更需关注的重点，最多2000字符，以较高权重参与摘要排序。 |
| `entityIds` | `[]` | 已知稳定人物标识，沿现有人工合并与删除映射读取。 |
| `participantNames` | `[]` | 按已存人名和别名解析参与人物，并结合话题及保留的近期摘要补足可明确对应的人物；同名歧义不猜。 |
| `maxCharacters` | `12000` | 所有输出正文共用的字符预算，最大40000。 |
| `maxSummaries` | `null` | 作者侧摘要的最多条数；未指定时只受字符预算约束。指定后选中摘要按原楼序输出。 |
| `summaryCharacters` | `null` | 作者侧摘要预算，计入总预算；默认取总预算的25%且不超过3000字符。 |
| `recentSummaries` | `0` | 优先纳入最近若干条摘要候选，仍受条数与字符预算约束。 |

摘要按完整条目纳入预算，保留人工摘要原文。自动摘要有可核对的地点修订时，返回有效内容和与该摘要关联的当前地点资料。预算按整条摘要计算。这些选项不会触发摘要重做、向量索引或额外模型调用。

结果包含 `identity`、`anchor`、`routerText`、`actors` 和 `coverage`。`routerText` 提供作者侧背景，不能视为人物已知。调用方按人物视角组织提示时，可读取相应 actor 的 `memoryText`。人物身份沿用现有合并与删除映射。

`memoryText` 区分本人说过、写过、展示过的内容，以及实际接收、旁听或亲见的内容。有依据时标出直接来源和证据楼，旧条目只有归档信息时标出归档范围。口头传达与人物仅被提及的记录冲突，且缺少该人获悉的证据时，保留发言和其他有依据的收件人。私密想法只给本人。提出承诺或计划的记录归提出人。记录明确已接受或已拒绝时，才向所列对象提供该条承诺或计划。人工原件沿用该条原文的知情范围，接口不另行返回人工原文列表。

未结事项只在全部记录的归属身份均指向同一个人、且此人并非仅被提及时，才进入该人的 `memoryText`。同一人的合并身份按一人计。多人事项仍留在原档案中。

有查询时，接口只用剩余空间为每人至多补一条有引文的消息，限于同一份合并记忆里的同一对话双方，并且该人物确实在随后收到这条与已命中内容有共同词组的消息。

没有实质档案材料的 NPC 可在原 `profileText` 预算内返回独立轻简介及来源标记，仅修改姓名或别名也保留这项参考；有实质档案材料或其它人工字段（含空）时只用其档案，不用 AI 简介补空。人工字段明确标注，人工空值保留“已明确清空，不补填”的含义。旧无引文简介另标历史来源；这些内容均占原有总预算，不增加额度。

`stateText` 的已保存情境标出原记录对应的 AI 楼号。读取时结合后续正文判断情境中的临时态度、安排是否仍然有效。

本方法使用千千结已有的轻量 BM25 纯排序挑选本地候选，属于按题筛选，不是完整语义或向量召回。`coverage.partial` 标记预算省略或人物资料、状态读取异常造成的不完整结果，`coverage.cseStatus` 单独报告人物状态资料是否已就绪；未准备好时返回 `not-ready`，当前没有有效资料时可以返回空文本，不表示调用失败。

## `getSnapshot()` 顶层结构

```js
{
  status: 'ready',
  identity: {
    hostChatId,
    qqjChatId,
    characterLocator,
    personaLocator
  },
  memory: { /* 摘要 */ },
  cse: { /* 人物状态 */ },
  people: { /* 千人档案 */ }
}
```

- `hostChatId` 是 SillyTavern 当前聊天标识。
- `qqjChatId` 是千千结用于隔离数据的当前聊天 UUID。
- `characterLocator` 和 `personaLocator` 标识当前角色与 Persona。
- 顶层 `ready` 只表示当前身份可读。三个业务分区必须分别判断自己的状态。
- 插件关闭或身份未准备好时，返回与 `getStatus()` 相同的 `disabled` / `not-ready` 结果，不会读取业务运行时。
- 某个业务分区读取或投影失败时，顶层仍保留 `ready` 和当前 `identity`，其它健康分区继续返回。失败的摘要或人物档案分区为 `status: 'error'` 并返回空列表；CSE不可用时为 `ready: false` 和空列表。调用方分别判断分区状态。

千千结还会核对各分区的聊天身份。尚未加载、属于其他聊天或当前不可用的分区返回空数组，不会触发后台准备或把上一聊天的数据交给调用方。

## 摘要分区 `memory`

```js
{
  status,
  syncStatus,
  headCheckpointId,
  floors: [{
    floorId,
    messageIndex,
    assistantSeq,
    summary,
    summarySource
  }]
}
```

- `status` 来自千千结的 `memorySnapshotStatus`，表示当前已加载快照是否可读；常见值为 `ready`、`syncing`、`unavailable` 或 `error`。分区尚未加载或聊天归属不匹配时为 `not-ready`。
- `syncStatus` 来自 `memorySyncStatus`，表示后台核对状态。后台同步不等于已保存快照失效。
- `headCheckpointId` 是当前已加载记忆快照的 checkpoint 标识；不可用时为 `null`。
- `floors` 只含已经正式保存且仍有效的摘要。某楼正在重新分析时，只要旧摘要仍有效，旧摘要也会继续返回。
- `summary` 是当前有效摘要的完整原字符串，保留换行，不会再次裁剪或概括。
- `summarySource` 通常为 `user` 或 `ai`；人工摘要优先于 AI 摘要。
- `messageIndex` 是 SillyTavern 聊天中的实际楼号；`assistantSeq` 是仅按 AI 消息计算的顺序号，两者不能互换。

未加载快照时，`floors` 为空。已加载但当前聊天确实没有摘要时，`status` 可以是 `ready` 且 `floors` 为空。

## 人物状态分区 `cse`

```js
{
  ready,
  currentSubjects: [{
    subjectEntityId,
    displayName,
    core,
    adaptive,
    situational
  }],
  floors: [{
    floorId,
    messageIndex,
    assistantSeq,
    status,
    deltaId,
    changesKnown,
    changes,
    savedSubjects
  }]
}
```

`ready` 表示已经保存且有效的摘要是否都有对应 CSE。摘要本身仍可能有缺口；它为 `false` 时，`currentSubjects` 或 `floors` 也可能包含已经保存的部分结果，调用方不应因此丢弃这些数据。

### 当前状态与逐楼历史

- `currentSubjects` 是按现有身份合并结果重放出的当前人物状态。
- `floors` 是逐楼保存的 CSE 状态和变化历史。
- `savedSubjects` 是该楼记录自身保存的状态快照，不是从第一楼累计到该楼的完整人物当前态。
- `status` 可能包括 `ready`、`noChange`、`pending`、`running`、`failed` 或 `notApplicable`。
- `deltaId` 是该楼已保存的状态变化记录标识；没有记录时为 `null`。

逐楼变化有两种需要明确区分的情况：

- `changesKnown: true` 且 `changes: []`：该楼已确认没有逐项变化。
- `changesKnown: false` 且 `changes: null`：旧记录没有保存可核对的逐项变化，含义是未知，不等于零变化。

已知变化按人物分组：

```js
changes: [{
  subjectEntityId,
  displayName,
  changes: [{ category, action, before, after }]
}]
```

`category` 对应 `core`、`adaptive` 或 `situational`；`action` 为 `add`（增加）、`update`（更新）、`refine`（调整）或 `remove`（移除）。`before` / `after` 使用下述状态条目结构，某一侧不存在时为 `null`。

### 状态条目

`core`、`adaptive`、`situational`，以及变化中的 `before` / `after` 都由以下字段组成：

```js
{
  id,
  text,
  visibility,
  reason,
  origin,
  towardEntityId,
  towardDisplayName,
  sourceFloorId,
  sourceAssistantSeq
}
```

- `id` 在来源条目未提供标识时为 `null`；当前逐楼历史快照和变化也可能不带 `id`。
- `text` 是状态正文，`reason` 是已保存依据。
- `visibility` 保留原有知情边界；调用方不应把私密认知改写成其他人物已知事实。
- `origin` 表示条目来源类型。
- `towardEntityId` / `towardDisplayName` 表示有明确指向的人物；无指向时为 `null`。
- `sourceFloorId` / `sourceAssistantSeq` 标记来源楼；旧记录缺失时为 `null`。

## 人物档案分区 `people`

```js
{
  status,
  revision,
  items: [{
    entityId,
    displayName,
    entityDisplayName,
    aliases,
    specialRole,
    selected,
    profiled,
    profile
  }]
}
```

- `status` 保留人物工作区当前状态，例如 `idle`、`loading`、`ready`、`savingSelection`、`savingProfile`、`savingAvatar`、`merging`、`deleting` 或 `generating`。处理中已有的列表仍可读取。
- `revision` 是人物工作区自己的版本号，与记忆 checkpoint 不同；未加载时为 `null`。
- `items` 复用“千人”页面的有效人物列表，已经应用人物合并、删除和身份投影，并排除用户本人。
- `entityId` 是人物稳定标识。CSE 中同一人物可用 `subjectEntityId` 对应，但并非每个 CSE 人物都一定已经进入千人列表或拥有档案。
- `displayName` 是应用有效档案名称后的显示名，`entityDisplayName` 是实体目录显示名，`aliases` 是当前别名数组。
- `specialRole` 标记角色卡等特殊身份；普通人物通常为 `null`。
- `selected` 表示是否已在“千人”中关注，`profiled` 表示是否已有档案。
- 未建档人物的 `profile` 为 `null`。

已有 `profile` 包含以下正文字符串字段：

| 字段 | 含义 |
| --- | --- |
| `name` | 正式姓名或最稳定主要称呼 |
| `aliases` | 长期别名、昵称、代称与头衔 |
| `gender` | 有明确依据的性别 |
| `age` | 有明确依据的实际年龄或年龄设定 |
| `birthday` | 出生日期、生日或对应纪念日 |
| `species` | 种族、物种或非人类别 |
| `notes` | 无法归入其他字段的稳定补充资料 |
| `height` | 身高或相对身高 |
| `build` | 骨架、体态、比例或胖瘦等体型 |
| `face` | 脸型、五官、肤色与面部观感 |
| `hair` | 发型、发色与发质 |
| `eyes` | 瞳色、眼型与目光特征 |
| `distinctiveFeatures` | 伤疤、纹身、气味、声音等辨识特征 |
| `clothingStyle` | 长期衣着风格或固定装束 |
| `appearance` | 其他必要外貌补充 |
| `occupation` | 职业、工作或长期专业职责 |
| `organization` | 所属、效忠或任职组织与阵营 |
| `socialIdentity` | 社会地位、公开身份、阶层或头衔 |
| `background` | 出身、成长、教育与关键过往 |
| `identityRelations` | 亲属、师徒、上下级等身份关系 |
| `personality` | 跨情境较稳定的核心性格 |
| `conduct` | 处理事务、决策与冲突的稳定方式 |
| `expression` | 稳定说话、语气与表达习惯 |
| `likes` | 持续偏好、兴趣或珍视对象 |
| `dislikes` | 持续反感、畏惧、禁忌或排斥事物 |
| `principles` | 稳定价值、原则与边界 |
| `nsfw` | 有明确依据且适合长期建档的成人向资料 |

`profile` 另含：

- `manualFields`：由用户人工保存的字段名数组。
- `source`：档案来源，通常为 `manual` 或 `generated`。
- `createdAt` / `updatedAt`：档案创建和更新时间。

公开快照不包含头像、人物整理进度、原始模型结果、API 设置、错误日志、宿主聊天正文或世界书内容。
