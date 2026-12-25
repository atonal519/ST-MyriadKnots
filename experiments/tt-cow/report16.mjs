// Offline report. Use independent medians for all columns, never fill missing long tasks with zero.
import {med,sum} from './analyze13.mjs';
const f=(v,n=2)=>v==null?'—':v.toFixed(n);
const pc=v=>(v>0?'+':'')+f(v)+'%';
const size=v=>v===0?'原循环':v;
const range=(r,n=2)=>r[0]===r[1]?f(r[0],n):r.map(x=>f(x,n)).join('–');
const line=(...a)=>'| '+a.join(' | ')+' |';
const table=(a,fn)=>a.map(fn).join('\n');
const parts=['op','epoch','host','root','input','other'];
export function report16(data){
  const {archives:{full,qa,trace},scope,counts,positive}=data;
  const big=full.rows.filter(s=>s.n===4000),arms=big.slice(1),cpu=trace.rows.filter(s=>s.n===4000);
  const cpuFor=v=>cpu.find(r=>r.cap===v.cap);
  const sims=full.cells.filter(s=>s.n===4000).sort((a,b)=>a.add-b.add||a.platform.localeCompare(b.platform)||a.cap-b.cap);
  const perf=table(full.rows,s=>line(s.n,size(s.cap),f(s.ms,1),s.cap?pc(s.deltaPct):'—',
    f(s.peak,1),s.detected+'/'+s.runs,s.headLong,s.tailLong,s.headTop,s.cap&&s.matched?s.shorter+'/'+s.matched:'—'));
  const byCell=table(sims,s=>line(s.platform,'+'+s.add,size(s.cap),f(s.ms,1),s.cap?pc(s.deltaPct):'—',
    f(s.peak,1),s.detected+'/'+s.runs,f(s.first),f(s.tail),f(s.resume),f(s.wait)));
  const loop=table(big,s=>line(size(s.cap),s.turns,s.extraReads,f(s.work),f(s.maxBatch),f(s.wait),
    f(s.resume),f(s.final),f(s.created),f(s.totalLoop),s.cap?f(s.deltaMs,1):'—'));
  const head=table(arms,s=>line(s.cap,f(s.before),f(s.firstWork),f(s.first),range(s.firstRange),
    s.beforeTall+'/'+s.runs,s.headTall+'/'+s.runs,f(s.firstRequest),f(s.firstResume),f(s.firstWait)));
  const mid=table(arms,s=>line(s.cap,s.middle.n,range(s.middle.records,0),s.middle.changes,range(s.middle.bytes,0),
    f(s.middle.wall),f(cpuFor(s).middle.cpu),f(s.middle.wait),f(cpuFor(s).middle.task),s.middle.hits));
  const tail=table(arms,s=>line(s.cap,s.tailCount,f(s.lastCost),f(s.tailWork),f(s.created),f(s.final),
    f(s.stages.projection),f(s.stages.indexes),f(s.stages.preparation),f(s.stages.firstGraph),f(s.tail)));
  const cpuSummary=table(cpu,s=>line(size(s.cap),s.runs,f(s.firstTask),f(s.firstCpu),f(s.lastTask),f(s.tailCpu),
    f(s.workCpu),f(s.resumeCpu),s.allTurns-s.adjacentSameTask,s.allTurns,s.guardsSwitched));
  const guard=table(arms,s=>line(s.cap,s.turns,...parts.map(k=>f(s.resumeParts[k],3)),f(s.resume),f(s.perGuardTotal,3)));
  const cpuGuard=table(cpu.slice(1),s=>line(s.cap,...parts.map(k=>f(s.resumeThreads[k],3)),f(s.resumeCpu)));
  const finalGuard=table(arms,s=>line(s.cap,...parts.map(k=>f(s.perTail[k],3)),f(s.final)));
  const matching=table(big,s=>line(size(s.cap),...s.matches.map(v=>f(v)),f(s.matchMs),f(s.stages.snapshot)));
  const paired=full.samples.filter(r=>r.cycle>=0&&r.n===4000);
  const mainTurns=sum(paired.map(v=>v.turns)),cpuTurns=sum(cpu.map(s=>s.allTurns));
  const firstWindows=cpu.reduce((v,c)=>v+c.headCross,0),lastWindows=cpu.reduce((v,c)=>v+c.tailCross,0);
  const drift=Math.max(...trace.samples.map(r=>r.drift));
  const measurements=trace.rows.map(r=>r.allTurns).reduce((a,b)=>a+b,0);
  const matchingSamples=full.samples.filter(s=>s.cycle>=0).length;
  const own=full.samples.filter(s=>s.cycle>=0&&s.cap!==0);
  const details=own.filter(s=>s.n===4000);
  const bytes=details[0].byteCounts.validated;
  return `# 第十六轮 · 只在旧楼完整落位后让行

2026-12-25　[作者建议](${scope.source}) · [第十五轮](ROUND15.md) · [逐批计时和正确性数据](measurements-round16.json)

## 结论

**4,000 楼旧楼分批后，三档合计 48 对的最长任务都缩短，仍有 48 次检出长任务。** 原循环中位数为 144.5 ms，64 / 128 / 256 条分别为 76 / 70.5 / 76 ms。128 条的首批窗口为 50.48 ms，其中循环前工作 48.08 ms，首批旧楼 2.05 ms。所有分批样本里，首批与长任务相交 34 次，尾批 2 次。两者都没有成为整轮最长任务。

- **最长任务受登记返回边界影响。** 42/48 次最长任务始于提交后复扫至返回期间，延伸到返回后的调用方工作。只比较完整落在登记内的长任务，三档中位数分别为 60.5 / 60 / 60.5 ms。38/48 次起于准备验图结束后、提交前验图开始前。该区间含写入与复扫，现有证据不能归因到单个函数。
- **恢复核对的主要成本是输入见证。** 4,000 楼三档累计恢复核对中位数依次为 267.67 / 131.84 / 67.51 ms，仅输入见证就有 249.13 / 122.66 / 62.79 ms。该核对每次遍历聊天，固定触发条数时核对量随楼数和让行次数一起增长。不能把验证成本当成等待，也不能删去核对。
- 整轮逐对变化中位数为 +7.21% / +0.17% / +3.13%。128 条组单对变化范围 −20.90% 至 +19.75%，中位数接近零不足以证明没有开销。建议把 128 条作为继续定位的候选，保留 256 条对照。下一步先请作者评估是否拆清上述两个时段，仍不合并匹配或改变校验。

## 设置和边界

- 实验分支 experiment/tt-page-peak-25 基于 76ffcdd，保留已有私下实验改动。固定 H＋16、验图每批 128 条、装配累计 128 条触发让行，装配触发时仍有在途记录。每次装配的实际条数和复制字节与前轮同输入逐批相同。未改插件源码、TT、公开接口、持久化格式、匹配逻辑、正文摘要及索引算法。
- 同一测试构建。原循环保留第十五轮调度，四组都记录匹配与落位。按已有楼顺序处理，完成复制、更新、完整校验并写入临时数组才计数。新楼单列。只在还有旧楼待处理时让行，不在循环前后另加让行，不引入字节阈值。前 7 次用 MessageChannel，第 8 次用计时器，之后循环。最后一批含随后创建的新楼，最终核对通过才进入投影。
- 每个新让行恢复时重新核对操作、epoch、聊天身份、宿主快照、实际根版本与输入见证。跨根读取再检查操作和宿主。在尾批结束、投影前再完整核对一次。根访问使用原存储接口，输入核对按原扫描证据遍历当前聊天。失效时放弃该操作，重试从原扫描路径开始。取消后不会自动续写。单批能装下、非 TT、没有完整见证、迁移或恢复专用路径继续走原循环。
- Windows 同机无头 Edge ${scope.engine}，Android 360×751 触摸与 Windows 1280×720 桌面模拟，合成内存存储。500 / 1,000 / 2,000 / 4,000 楼各追加 5 或 128 楼。每个组合用四轮平衡顺序轮换四档。主矩阵 ${counts.full} 次，预热 ${counts.warm} 次，共用档 ${counts.qa} 次，另跑线程跟踪 ${counts.trace} 次，合计 ${counts.total} 次。
- 单位 ms，列内独立取中位数。整轮变化先按端、楼数、追加量和轮次逐对计算，再取中位数。长任务按登记期间开始的浏览器 longtask 统计。最长任务中位数只用检出样本，缺失显示 —，同时列检出次数。少量检出不能据此比较稳定性。以下统计排除预热和共用档，独立线程跟踪不混入主矩阵。

## 同机对照

主矩阵每行 16 次。首批、尾批相交列为相应窗口内有长任务的登记次数。首批最长列为首批窗口与整轮最长任务相交的次数。缩短列只在同一对均检出时比较。原循环的首尾两个窗口相同，均覆盖首扫末次恢复至准备验图首次请求让行。

| 起点 | 旧楼触发 | 整轮 | 整轮配对变化 | 最长任务 | 检出 | 首批相交 | 尾批相交 | 首批最长 | 缩短 / 可比 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
${perf}

### 4,000 楼的返回边界

原口径记录在登记期间开始的整条长任务。测试程序在登记返回后继续做独立冷读等工作。如果这些操作和登记末尾位于同一条任务里，完整任务时长会包含登记结束以后的部分。以下直接复算同一批原始时间戳，不改变调度。

- 「截到返回」先对每条长任务与登记窗口取交集，再选最长。「完整在内」先排除跨过返回时刻的整条任务，再选最长。每档每次都至少有一条完整在内的长任务。
- 「跨界超出」仅在最长任务跨界的样本中统计超出返回时刻的时长。位置按任务开始时刻归类，不能证明整个任务均由该区间的工作造成。
- 「两次验图间」从准备验图返回至提交前验图开始。包括保存阶段、分批写入、提交前复扫、构建输入指纹等。未独立测量其中每个子步骤的贡献。

| 触发 | 原口径 | 跨界次数 | 跨界超出 | 截到返回 | 截后起于两次验图间 | 完整在内 | 完整在内且起于两次验图间 |
|---|---:|---:|---:|---:|---:|---:|---:|
${table(big,s=>line(size(s.cap),f(s.peak,1),s.audit.beyond,f(s.audit.over),f(s.audit.clipped,1),s.audit.clippedLocations.prepareToPre??0,f(s.audit.contained,1),s.audit.containedLocations.prepareToPre??0))}

独立跟踪 4,000 楼每档 8 次。三个分批档完整任务中位数为 ${cpu.slice(1).map(r=>f(r.peak,1)).join(' / ')} ms。主矩阵和独立跟踪的采样时段及计时负担不同，不合并计算。

### 4,000 楼逐端结果

每行 4 次。首尾为观察窗口的墙钟，完整普通任务时长见独立线程跟踪。恢复核对与主动等待均为本次登记内旧楼让行的累计值，不含尾批最终检查。

| 模拟端 | 追加 | 触发 | 整轮 | 配对变化 | 最长任务 | 检出 | 首批窗口 | 尾批窗口 | 恢复核对 | 主动等待 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
${byCell}

## 4,000 楼的分批开销

每次都复制、重绑并完整校验 4,000 楼，旧楼输出按单条 JSON 的 UTF-8 长度求和共 ${bytes.toLocaleString('en-US')} B。无冻结楼，定位、前驱和助手序号均无变化。字节计算、匹配摘要和逐条比较放在登记计时结束后。额外根读取包含尾批最终核对，属于模拟接口调用。最慢批先对每次登记取旧楼处理时间最大值，排除新楼、等待和核对。

| 触发 | 让行 | 额外根读取 | 旧楼净处理 | 最慢批 | 主动等待 | 恢复核对 | 尾批核对 | 新楼 | 整个循环 | 整轮配对差值 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
${loop}

### 首批

从首扫末次恢复至第一次旧楼让行请求。请求和实际恢复均以登记开始为零点。首批窗口达到 50 ms 的次数与浏览器整条长任务检出分开列出，50 ms 仅作观察。

| 触发 | 循环前 | 首批旧楼 | 首批窗口 | 窗口范围 | 循环前 ≥50 | 窗口 ≥50 | 请求时刻 | 恢复时刻 | 首次等待 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
${head}

### 中间批

按批次统计，剔除首尾两批。CPU 和完整任务来自独立跟踪。完整任务包含本批开始前的核对。每批的完成数、变化数、字节、时间、等待和任务编号保留在 samples[].batches。

| 触发 | 主矩阵批数 | 旧楼数 | 变化合计 | 复制字节范围 | 处理墙钟 | 处理 CPU | 主动等待 | 完整任务 | 处理与长任务相交批数 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
${mid}

### 尾批

从最后一次恢复至准备验图首次请求让行。验图前准备包括组织 run、保存阶段、状态和检查点指纹、最终见证等工作。窗口还包含少量过渡操作。

| 触发 | 剩余旧楼 | 恢复核对 | 旧楼 | 新楼 | 尾批核对 | 前缀投影 | 索引和键 | 验图前准备 | 验图首批 | 尾批窗口 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
${tail}

### 主线程 CPU 与实际任务切换

独立跟踪把每个标记定位到同一渲染主线程的 ThreadControllerImpl::RunTask，以 tts 差值估算 CPU，包含标记成本，未计后台线程。墙钟对齐最大偏差 ${f(drift,4)} ms。所有起点的独立样本共记录 ${measurements} 次旧楼让行。下表列出 4,000 楼的完整普通任务。首、尾窗口内另有任务切换的样本分别为 ${firstWindows}、${lastWindows}。核对跨任务列包括最终核对。

| 触发 | 采样 | 首任务墙钟 | 首任务 CPU | 尾任务墙钟 | 尾任务 CPU | 旧楼净 CPU | 恢复核对 CPU | 相邻批切换任务 | 让行数 | 核对跨任务 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
${cpuSummary}

## 恢复成本

4,000 楼主矩阵共 ${mainTurns} 次恢复，独立跟踪共 ${cpuTurns} 次恢复。下面先按每次登记累加，再分别取中位数。操作、epoch、身份与宿主包括根读取前后核对。根版本包括读取当前根、核头和版本。输入见证检查原始内容、选中回复、楼标、排除状态、相邻见证等。其他包括标记与调度记录。主动等待单列，不能通过墙钟减去 CPU 推算。

| 触发 | 恢复次数 | 操作 | epoch | 身份与宿主 | 根版本 | 输入见证 | 其他 | 核对墙钟合计 | 单次核对中位数 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
${guard}

| 触发 | 操作 CPU | epoch CPU | 身份与宿主 CPU | 根版本 CPU | 输入见证 CPU | 其他 CPU | 核对 CPU 合计 |
|---|---:|---:|---:|---:|---:|---:|---:|
${cpuGuard}

| 尾批最终核对 | 操作 | epoch | 身份与宿主 | 根版本 | 输入见证 | 其他 | 墙钟合计 |
|---|---:|---:|---:|---:|---:|---:|---:|
${finalGuard}

## 四次候选匹配

未合并任何一次调用。主矩阵 ${matchingSamples} 次纯追加，每次前 3 个调用使用同一旧楼数组、同一候选数组，第 4 次使用同一旧楼数组和新的候选切片。四次的楼层数均为起始楼数，候选数均为起始楼数加新增楼数。各组中相同位置的对象引用一致，四份结果为不同对象。匹配字段、两个索引映射、未匹配和歧义集合的摘要一致。每次全部旧楼都匹配，未匹配候选等于追加数，歧义为 0。该结果仅限这类合成输入，不能证明其他场景可共享结果。

| 4,000 楼触发 | 入口 | 孤立楼标检查 | 稳定楼数 | seal | 匹配合计 | 输入快照 |
|---|---:|---:|---:|---:|---:|---:|
${matching}

**无效跟踪与复跑。** 首次独立跟踪的 1,000 楼及 500 楼组分别出现 0.347 ms、0.062 ms 的单段时间戳偏差，超过沿用的 0.05 ms 门槛。保留未完成记录，两个高度各整组重跑并按相同标准复核。表中仅使用完成且合格的跟踪。主矩阵 256 次未重跑。

## 中断、恢复与回归

- 两端 × 3 档 × 4 节点共 24 组。500 楼分别在首批落位前取消、已请求让行且未恢复时取消、首次恢复核对后改正文、尾批结束后追加消息。另用 180 楼覆盖换聊天、宿主身份变化、替换数组、缓存版本变化、锚点、swipe、楼标、排除、另一写入者抢先提交根、读根期间换数组，两端共 20 组。
- 初次正文注入误用了短档的固定下标 4。在 500 楼档中该位置是用户消息，改变文本没有改变用户稳定锚点，登记正常提交。两端分别在原循环和分批路径单独复核，用户文本变化且锚点不变时完整冷读摘要均与原档相同。正式失效用例按第三个旧楼的实际定位修改助手正文及选中回复，重跑全部用例。用户消息文本对照不计入失效次数。
- 44 组失效均未进入投影、索引、验图或根 CAS，中断操作无写入。另一个写入者提交根的用例单列其版本变化。重试首扫命中旧证据为 0，全部从头完成三次验图与存储装配，独立冷读通过。尾批追加的 6 组保留新消息并在同一实例重试，其余使用独立重开和干净的原合成输入。
- 另用 4 条触发的短档两端共 ${positive.length} 对。前插用户消息影响 12 个定位，中插助手消息影响 10 个定位、1 个前驱和 10 个序号，中插后在已落位数为 5 和 9 时完成第 4 和第 8 个旧楼。迁移档因没有普通扫描见证而保持原循环，12 个冻结楼按原顺序沿用原对象。6 楼状态档验证实体、状态增量及重放。与第十五轮未分批构建共用相同起点，完整冷读摘要、根、检查点和版本均相同。
- ${counts.total} 次浏览器登记核对根、检查点、版本、独立冷读摘要、H＋16 的写入序列、验图输入与摘要次数、装配序列。扣除额外根核对后，模拟读写与删除次数一致，冷读无写入。既有 120 组中断与恢复、16 组成功与冲突、16 组验图顺序与隔离、8 组异常分类、4 对临时副本故障、51 组装配调度、20 项定向校验、41 组扫描、200 组混合变更和 32 组登记中变更通过。
- ${data.safety.pass} 项存储安全、${data.adjacent.pass} 项相邻回归通过。TT-QA v1 已对照 EXPECTED 和 11 项 SHA256，6 份起点摘要匹配。CHAT-01、CHAT-04 数据层、STORE-01、STORE-02 存储模拟和 PERF-01 追加部分通过。短长档为 24、360 条消息，对应 12、180 个助手楼，浏览器共用档按前轮验图每批 8 条，装配触发仍为 128 条。
- [TT 最新正式版 2.5.1](https://github.com/Darkatse/TauriTavern/releases/tag/v2.5.1) 涉及扩展来源确认及 Agent 记录读写修复。[扩展存储](https://github.com/Darkatse/TauriTavern/blob/v2.5.1/docs/API/Extension.md) 仍无跨键事务。[原生 ST 1.20.1](https://github.com/SillyTavern/SillyTavern/releases/tag/1.20.1) 仅测模拟回退。本机 TT 版本未确认。未测真机宿主、前台交互、桥接、磁盘、功耗、真实同步和 413，既有同步共存峰值风险仍在。

## 复现与字段

在隔离工作树的 experiments/tt-cow 运行，Node ${scope.node}，已有 Vite、Playwright、Edge。$old 指向六份合成起点，$p 和 $out 为不同的新空目录。TT_FIXTURE_ROOT、PLAYWRIGHT_ENTRY、CHROMIUM_PATH 沿用上轮。逐条检查退出码，不与其他基准同时运行。文件均采用排他创建。

~~~powershell
node browser16.mjs "$old" "$p/qa.jsonl" qa
foreach($n in @(500,1000,2000,4000)){node browser16.mjs "$old" "$p/full-$n.jsonl" full $n}
foreach($n in @(4000,2000,1000,500)){node browser16.mjs "$old" "$p/trace-$n.jsonl" trace $n}
$env:LAB16_LIMIT="4"
node --import ./loader15.mjs anchor16.mjs "$old" "$p/userBase.json"
node --import ./loader16.mjs anchor16.mjs "$old" "$p/userPost.json" "$p/userBase.json"
node --import ./loader16.mjs interrupt16.mjs "$old" "$p/interrupt.json"
node --import ./loader15.mjs state15.mjs "$p"
node --import ./loader15.mjs cases15.mjs "$old" "$p/baseline.json" baseline
node --import ./loader16.mjs positive16.mjs "$old" "$p/positive.json" "$p/baseline.json"
node --import ./loader16.mjs category14.mjs "$old" "$p/category.json"
node --import ./loader16.mjs stress14.mjs "$p/stress.json"
node --import ./loader16.mjs cases14.mjs "$old" "$p/short.json"
$env:LAB16_LIMIT="64"
node --import ./loader16.mjs cases14.mjs "$old" "$p/mid.json" mid
$env:LAB16_LIMIT="4"
node --import ./loader16.mjs ownership14.mjs "$old" "$p/ownership.json"
$env:LAB13_LIMIT="8"
$env:LAB14_BUDGET="8"
$env:LAB11_COMPARE="1"
node --import ./loader16.mjs cases11.mjs "$old" "$p/prefix.json"
$env:LAB11_COMPARE="0"
$env:LAB13_BODY="1"
node --import ./loader16.mjs cases12.mjs "$old" "$p/previous.json"
$env:LAB13_BODY=$null
$env:QQJ_TEST_PACKED="1"
$env:QQJ_LAB_MODE="runsHot"
node --import ./loader16.mjs --test --test-concurrency=1 --test-reporter=spec round8.test.mjs round7.test.mjs round6.test.mjs round5.test.mjs *> "$p/safety.log"
$env:QQJ_TEST_PACKED=$null
$env:QQJ_LAB_MODE=$null
node --import ./loader16.mjs --test --test-concurrency=1 --test-reporter=spec ../../tests/v3-foundation.test.mjs ../../tests/chat-memory-migration.test.mjs ../../tests/v3-chat-fork.test.mjs ../../tests/memory-transfer-graph.test.mjs ../../tests/memory-transfer.test.mjs *> "$p/adjacent.log"
$env:LAB16_LIMIT=$null
node summarize16.mjs "$p" "$out"
~~~

measurements-round16.json 中各档 cap=0 表示原循环。archives.full、archives.qa、archives.trace 保存每次的 samples、按楼数和触发数汇总的 rows、再按设备和追加量细分的 cells。samples 的 batches 中 work 为净处理，wait 为请求至实际恢复，gate 为恢复核对，final 为另列的尾批最终核对。audit 中保存整条、窗口交集和完整在内三种口径及时间边界。trace 中各段的 first 和 last 指向同一样本内的 tasks 编号。matches 按调用顺序保存输入数量、数组及逐项对象代次摘要、绑定结果摘要与耗时。scope 列出单位和字段定义。
`;
}
