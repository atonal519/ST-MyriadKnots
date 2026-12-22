# 千事后端接口合同

适用：1.2.0。本文记录现行存档与接口语义，模型生成、完成状态及后续操作分开说明。其它读取接口见[公开 API](public-api.md)。

千事把每个有效 FloorMemory 上的可选 `qianshiDelta` 作为唯一持久事件增量。Graphology 图只由当前聊天中仍可达、仍有效的 FloorMemory 重放得到，不单独保存第二份事件账本。

## 摘要同次输出

新楼仍只调用现有摘要 API。请求 `payload.qianshiCandidates` 提供与本楼人物、当前故事时间和未完事项相关的旧事项候选；候选键是本次请求内的 `candidate-N`，模型不得输出后端 UUID。

新生成的千事事件不再输出重要标记。旧增量中的可选布尔字段 `important` 仍由 schema 接受，以保持历史档案可读；编译器不会新建该字段，派生图和公开快照也会忽略旧值。

响应可选字段：

```json
{
  "summary": "原有摘要",
  "qianshi": {
    "events": [
      {
        "key": "event-1",
        "title": "晚饭安排",
        "description": "众人约定晚饭后继续讨论",
        "status": "planned",
        "storyTime": "当晚",
        "scheduledTime": "晚饭后",
        "people": ["人物名"],
        "object": "讨论安排",
        "matter": true,
        "links": [{ "candidateKey": "candidate-1", "kind": "progress" }]
      }
    ],
    "order": [
      { "before": "candidate-1", "after": "event-1", "certainty": "explicit" }
    ]
  }
}
```

`qianshi` 缺失、格式错误或部分条目错误不会令摘要重试。编译结果区分：

- `ready`：存在有效事件，且本楼千事字段已完整处理。
- `empty`：模型明确返回空事件，表示本楼已检查但没有事件增量。
- `partial`：保留合法事件，同时记录未能编译的条目数和简短原因。
- `pending`：字段缺失或整体无效，摘要照常保存，本楼可由手动历史任务补齐。

事件 ID 与事项 ID 由程序生成。新的一次性事件也有独立记录线，但不进入持续事项的待接续候选；旧记录的空事项 ID 仍可读取。模型只能用本批 `event-N` 和输入 `candidate-N` 建立关系；`progress` 推进当前状态，`context` 只表示同一事项的倒叙补证或背景。同一对象的不同安排默认是不同事项实例。

## FloorMemory 增量

新字段为可选 `qianshiDelta`。旧 FloorMemory 没有该字段时仍可读取，含义是“尚未整理千事”。`qianshiDelta` 保存：

- 编译状态、原因和覆盖时间；
- 本楼新增事件及其来源楼；
- 事件推进的事项实例；
- 明确的事项接续和时间先后关系；
- 本次候选数量与字符规模。
- 可选的人工关注覆盖（`trackingOverrides[{matterId, following}]`）及单事件删除标记（`deletedEventIds`）。它们随持有事件增量的 FloorMemory 一起重放；图投影隐藏被删事件并清理指向它的关系，不改写保留事件的历史状态。

人工状态修订分为事件级字段覆盖与整线状态覆盖。整线覆盖通过 `manualMatterStatusOverrides[{matterId,status}]` 记录，恢复自动判断只清除此覆盖；事件级字段通过 `manualEventOverrides` 按稳定 `eventId` 保存。人工关注态由 `trackingOverrides` 单独表示，不能用停止关注代替已完成。单事件删除标记仍只隐藏指定事件及其关系端点，不对其他事件执行父子级联删除。

普通摘要文字修订保留原 delta；主动重提刷新模型字段，按稳定事件 ID 合回人工字段，无法匹配时保留旧千事并提示。已存千事重判同样保留人工修订。

### 人工发生时间

详情编辑提供前缀、年、月、日、时钟五格。复用共用中文数字解析，纪年前缀、具名月份和闰月身份保留，不据此猜测完整历法。时钟可填 `HH:mm`、`HH:mm~HH:mm` 或 `卯时`、`卯初`、`卯正一刻`及起止范围。十二时辰、初正保留时间范围，不补一个精确分钟；刻按十五分钟通行约定细分，须明确初正，支持初刻及一至三刻。未分初正的刻不猜唯一钟点；未细分子时不自动换日。未修改五格时保留原始时间全文；修改时通过既有 `editQianshiEventText` 接口提交 `storyTime` 与 `expected.storyTime`，沿既有并发与提交检查保存，不调用模型。

时间覆盖写入 `manualEventOverrides[{eventId,storyTime}]`，明确清空保存为 `null`。人工时间独立于来源楼时间：清空或仅填写时钟不会从楼层日期补全。图、页面日期分组、候选索引与召回共用此时间投影。刷新、重新提取及重判保留人工时间；约定时间 `scheduledTime`、楼层时间、摘要、CSE 和当前故事时钟不随此编辑改写。

详情编辑的人物可从当前已识别人物目录多选，按稳定实体 ID 保存到 `manualEventOverrides[{eventId,people}]`；没有稳定身份的旧姓名项只保留原记录，不按同名猜配。约定／预计时间使用独立的五格编辑，写入 `manualEventOverrides[{eventId,scheduledTime}]`；明确清空写入 `null`，未修改时不写该字段，保留原相对时间全文。旧调用未提供 `people` 或 `scheduledTime` 时均保持原值。两项人工覆盖随事件在全图、增量候选、重新提取、重判和冷读中沿用。

## 公开桥

现有 `globalThis.qqj_v3_public_bridge_v1` 保持原样。千事使用独立桥：

```js
const bridge = globalThis.qqj_qianshi_backend_v1;
```

### `getStatus()`

同步返回当前已加载快照的状态、锚点、覆盖率和历史任务状态，不刷新后端、不调用模型。

### `getSnapshot()`

同步返回当前已加载快照的深复制：

```js
{
  status: "ready",
  identity: { qqjChatId },
  anchor: { narrativeGeneration, headCheckpointId, rootRevision },
  coverage: {
    eligibleFloors,
    readyFloors,
    emptyFloors,
    completeFloors,
    partialFloors,
    pendingFloors,
    degradedFloors,
    unavailableFloors,
    processable: { eligibleFloors, readyFloors, emptyFloors, completeFloors, partialFloors, pendingFloors, degradedFloors, unavailableFloors, frozenFloors }
  },
  events: [],
  matters: [],
  relations: [],
  timeline: { segments: [], undatedEventIds: [], hasGlobalLatest, globalLatestGroupId },
  currentProgress: { text, characterCount, eventIds, matterIds },
  history: { status, jobId, processedFloors, totalFloors, calls, message }
}
```

`events` 字段为 `id`、`matterId`（独立日常事件为 `null`）、`updatesMatter`、`title`、`description`、`status`、`actionStatus`、`statusManuallyEdited`、`timeManuallyEdited`、`storyTime`、`scheduledTime`、`people[{entityId,name}]`、`object`、`sourceFloorId`、`sourceFloorMemoryId`、`sourceAssistantSeq`、`sourceMessageIndex`。`sourceMessageIndex` 沿用插件现有宿主楼号显示口径，`status` 表示这次进展后的整线状态，`actionStatus` 表示本条动作状态；人工覆盖标记只说明字段来源，旧调用方可忽略新增字段。

一次场景可以推进一个或多个事项。单独保存的事项进展用 `narrativeEventId` 指向场景，沿用该事项的标题、人物、物件和原定时间。明确改期时优先采用对应进展里的 `scheduledTime`。年表展示场景一次，跟进提醒保留各自的进展和剩余目标。

`coverage` 顶层计数继续统计当前快照中的全部楼；`coverage.processable` 只统计当前聊天的非冻结楼覆盖。`frozenFloors` 单列导入的只读历史；实际是否进入补齐计划仍由楼层状态、来源和输入预算决定。冻结历史事件仍可查看和召回，但不会因缺少千事字段显示为当前可补齐楼。

历史补齐逐楼结果以 `saved-complete`、`saved-partial` 区分完整与部分保存；部分保存保留编译器给出的中文原因，`savedPartialFloors` 计入最终部分完成状态。提交后回读确认沿用相同分类。

`matters` 字段为 `matterId`、`title`、`description`、`status`、`object`、`people`、`storyTime`、`scheduledTime`、`following`、`trackingOverride`、`origin{eventId,title,description,storyTime,scheduledTime,sourceFloorId,sourceAssistantSeq}`、`latestEventIds`、`eventIds`、`sourceFloorId`、`sourceAssistantSeq`。`following` 是各入口共享的当前关注态；`trackingOverride` 为 `true`、`false` 或 `null`（沿事件状态默认计算）。`relations` 字段为 `id`、`type`（`progress` 或 `before`）、`fromEventId`、`toEventId`、`certainty`。调用方拿不到 Graphology 实例或内部可变对象。

`timeline` 是完整页面使用的展示投影，只保存分段、日期组和事件 ID，不复制或裁短事件正文。可靠的剧情发生日期优先于来源楼和事项推进顺序；同日双方都有明确分钟时按分钟排序，否则保持稳定顺序。不同明确纪年、不可比较日期和时间未明事件不会被强行塞进一条虚假的统一时间轴。该投影按事件各提取一次排序键，不使用召回小集合的两两比较。

`currentProgress` 仍是供公开读取和前端展示的详细进度快照，不直接等于正文注入。正文生成会从同一可达图准备有界千事候选，并让它与既有历史／人物材料共用一次选材：`[相关时间线]` 只保留实际选中的事项起因、关键进展或独立事件，`[相关跟进事项]` 可包含状态为 planned / inProgress 或已完成但人工继续关注的候选；已完成事项正文仍明确标为已完成，作为背景而非当前行动指令；不因话题变化、时间未知或经过数日直接消失。千事独立块同时标出实际选中事件和事项来源资料的最高 AI 楼序；没有可显示的千事材料时不单独显示范围行。候选进入模型不等于最终必然注入。没有既有历史／人物候选时不为千事单独调用模型，而使用同一有界候选的保守本地投影。scheduledTime 仅作为约定期限，不作为已经发生的时间。最终投影仍受4000字符及召回总预算限制，也不修改事件、事项、关系或公开快照。

### `read()`

异步返回调用时当前已加载快照的深复制。它不刷新后端、不调用模型、不启动历史任务；调用方可用 `anchor` 判断快照是否仍适用。

### `prepareHistory(options?)`

异步只读规划历史补齐，不调用模型：

```js
await bridge.prepareHistory({
  maxInputTokens: 70000,
  maxOutputTokens: 30000,
  includeEmptyFloors: false
});
```

`maxInputTokens` 是可调批次容量，当前默认 70000；`maxOutputTokens` 当前默认 30000。结果包含可处理楼、因缺 FloorMemory 而不可处理楼、预计批次、预计 API 调用数和保守的输入 token 上界。规划时每楼按 24,000 字符的候选上界预留；执行时各楼共享候选池、去重候选，并用实际请求重新核对容量。完整楼正文不会仅为凑固定楼数而截断；若单楼完整请求超过输入预算，该楼完整跳过且不调用模型。

默认只补没有可用事件且尚未处理完成的楼；已有可用事件的保旧结果结束本轮历史处理，质量诊断仍保留。只有用户在“补齐旧楼”中明确选择时，`includeEmptyFloors: true` 才会把真实 `qianshiDelta.status === 'empty'` 且无事件的单楼重新纳入计划；已存在事件、人工删除、审核候选、ready 结果及聚合来源仍跳过。重查仍经过原预览、预算、批次、来源校验与逐楼提交，只替换该楼的千事增量；取消不调用模型，模型再次返回空数组也只保存这次判定，不自动重试。

### `startHistory(planId)`

显式执行最近一次仍有效的计划。每个批次至多一次模型请求，无自动格式重试；逐楼编译并只替换对应 FloorMemory 的 `qianshiDelta`，已有摘要及人工字段逐字保留。成功楼立即保存，失败和未处理楼可继续。

### `stopHistory()`

停止当前历史任务。已保存楼保持有效；再次 `prepareHistory()` / `startHistory()` 不重发已经完整覆盖的楼。

## 成本与状态边界

- 新楼：千事不增加摘要之外的 API 调用。
- 旧楼：历史处理按规划批次请求；整理流程的末尾跟进复核单独计数。预计量以本次预览为准，不按人物固定拆请求。
- `getStatus()`、`getSnapshot()`、`read()`、`prepareHistory()` 均不调用模型。
- 只有显式 `startHistory(planId)` 可以触发旧楼历史模型请求。
- 读取、打开前端或订阅状态不会自动启动历史任务。


### 完成状态与续做

`qianshiDelta.status` 保留编译质量，整理工作流另记本轮是否保存、哪些楼还需要处理。`partial` 且已有可用事件时可以完成历史整理，保留原值和质量诊断，不反复自动请求模型；真正缺结果、未处理或请求／保存失败的楼继续保留待续范围。

“补齐旧楼”负责还没有事件记录的楼。已有记录的历史缺口在“整理”中选择继续未完成楼，无缺口时可仅复核跟进。指定单楼或闭合楼号范围，只重判所选楼。需要全量重判时明确选择“整理全部已存千事”。全量或续做在历史缺口处理完成后可做末尾跟进复核。原值保留或局部错引不要求用户修改内部编号才能继续。

人工编辑通过原事件详情、状态和跟进操作保存。事实完成与停止跟进分别处理；已结束且无后续意义的临时事项可停止跟进，原历史仍可查。跟进复核失败单独保留接续信息，历史成功楼保持有效。

### 已存千事重判的关联兼容

单个 FloorMemory 最多保存 160 条事件、320 条不同有效关系；每条事件最多保存 40 位人物。超出事件或关系容量时，保留容量内的合法内容并标记部分整理；关系先解析有效端点并按关系 ID 去重，重复项不占容量。单条事件的人物超过 40 位时该事件不保存，其余合法事件继续编译；若没有可保存事件，结果保持待补状态并给出原因。

重判保留原事件 ID 和事实文字，整组暂存后只提交一次；请求前后复用同版本存档并核对 root 与正文，不逐楼重读整档。
所有千事编译入口共用关联归一化：`kind/type`、`candidateKey/candidate/targetKey/target/to` 转成标准字段后才校验。重判仅保留接续关联，背景关联不改变事件归线。未知关联类型不能默默当作接续，错误候选不能降级为新线。
精确对应旧记录但引用有误时，原条目及其关系保留，其他有效条目继续处理；旧编号无法对应或状态无效的条目不覆盖已有结果。整份返回无法解析时，该请求没有新千事可提交，已保存结果保留。模型省略 `matter` 但给出有效接续时，可以由关联确定事项归属。

模型的整线状态、动作状态在共用编译器中先统一大小写、下划线、连字符及空格（例如 `in_progress` → `inProgress`），再按现有状态集合校验；存档仍只保存规范值，无法识别的状态不猜测。

历史补齐和重判提示词明确列出规范状态；共用模型编译器兼容有限的明确等价词，例如 ongoing/underway→inProgress、done/finished→completed、canceled→cancelled，以及常见中文状态。等价词只改变表示方式，不推断自然剧情；无法识别的词仍拒绝。

删除通过既有事件人工修订事务，在所属 FloorMemory 增加稳定 eventId 标记，不调用模型。删除场景时，投影也会移除确认框列出的进展，其 `narrativeEventId` 指向该场景。单独删除进展会保留原场景和其他进展。首/中/尾记录被删除后，其余记录沿同一 matterId 线性接续，人工整线状态保持优先；删空后事项线不再投影。带删除标记的增量候选回建完整投影，热/冷结果一致。原起点删除后的刻度只沿相同事项继续，整线删空不降为独立提醒。

同 user 的冻结召回仍不重选材；只读核对明确删除身份，撤被删事件行、受影响的待接续行及关联刻度提醒，不加入新材料，历史回执不改写。新回执仅签名保存已选事项的删除指纹，旧回执签名保持可读。

“整理”旁仅在存在异常时显示“处理异常”。异常弹窗按当前宿主楼号列出需操作的原因，使用与普通千事相同的阅读、编辑、删除及状态入口；旧审核候选仅作兼容读取。断链事件仍进入年表，失效关联单独排除。已可靠保存的保旧质量差异按上文完成语义处理；希望再判断时，可主动在“整理”中指定范围。
