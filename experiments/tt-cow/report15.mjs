// Render the observation window, including the two explicit task boundaries.
// Keep independent thread-time samples separate from primary wall times.
const f=(v,n=2)=>v==null?'—':v.toFixed(n);
const pct=v=>v==null?'—':(v>0?'+':'')+f(v,2)+'%';
const row=(...v)=>'| '+v.join(' | ')+' |';
const range=(r,d=1)=>r[0]===r[1]?f(r[0],d):r.map(x=>f(x,d)).join('–');
export function report15(data){
  const {scope,archives:{full,qa,trace},counts,positive}=data;
  const big=full.rows.at(-1),cdp=trace.rows.at(-1),wall=big.stages,cpu=cdp.stages;
  const st=(k,d=2)=>f(wall[k].ms,d);
  const top=full.cells.filter(o=>o.n===4000).sort((a,b)=>a.label.localeCompare(b.label,'en',{numeric:true}));
  const curves=full.rows.map(r=>row(r.n,r.runs,f(r.control,1),f(r.ms,1),pct(r.deltaPct),
    f(r.oldLoop),f(r.loop),f(r.deltaLoopMs),f(r.oldPeak,1),f(r.peak,1),r.matched+'/'+r.runs)).join('\n');
  const growth=full.rows.map(r=>row(r.n,f(r.stages.before.ms),f(r.stages.validated.ms),f(r.stages.created.ms),
    f(r.stages.after.ms),f(r.stages.window.ms),f(r.task,1),r.top+'/'+r.runs)).join('\n');
  const profile=top.map(r=>{
    const [,add,platform]=r.label.split('/');
    return row(platform,'+'+add,r.runs,f(r.stages.before.ms),f(r.stages.validated.ms),f(r.stages.created.ms),
      f(r.stages.after.ms),f(r.oldPeak,1),f(r.peak,1),pct(r.deltaPct));
  }).join('\n');
  const stages=[
    ['scanEnd','扫描尾段、分区和统计'],['entryMatch','入口匹配'],['orphanMatch','检查孤立楼标时匹配'],
    ['orphanDecide','检查孤立楼标时判断稳定范围'],['stableMatch','确认稳定楼数时匹配'],['stableDecide','确认稳定楼数的其余判断'],
    ['inputSnapshot','组装输入快照'],['snapshotEncodeHash','快照序列化、指纹及返回'],
    ['stableSlice','稳定候选和冻结楼集合'],['memoryIds','已有记忆楼集合'],['sealMatch','seal 内匹配'],
    ['unmatched','未匹配判断'],['excluded','排除见证和不可见来源'],['reviewTail','复核与候选尾段'],
    ['aligned','构造 aligned'],['usedIds','构造 usedFloorIds'],['checkExcluded','检查已摘要楼排除变化'],
    ['deletion','删除和保留判断'],['identity','位置、身份和不变判断'],['recovery','生成标识并读取未完成记录'],
    ['validated','已有楼复制、重绑定、校验和落位'],['created','新楼创建和落位'],
    ['afterLoop','目标位置及排除集合'],['projectCall','投影参数和当前状态标识'],
    ['prefixMaps','楼层集合与来源顺序'],['aggregateBoundary','聚合记忆边界'],
    ['memoryFilter','过滤 floorMemory'],['deltaFilter','过滤 stateDelta'],
    ['deltaReachable','检查可达 delta'],['entityReferences','收集实体引用'],['entityBounds','投影实体边界'],
    ['capability','基线和能力判断'],['indexes','buildFoundationIndexes'],['indexKeys','现有与新增索引键'],
    ['floorIds','楼层标识和实时来源'],['newDeltas','新增 delta 筛选'],['runBase','构造 run'],
    ['capturing','保存 capturing'],['validating','保存 validating'],['stateFingerprint','状态指纹'],
    ['checkpoint','创建检查点头与范围'],['fingerprints','构造检查点输入指纹'],['refs','产物引用和校验信息'],
    ['guard','准备验图前核对见证'],['prepare','准备验图进入首批直至请求让行']
  ];
  const byStage=stages.map(([k,label])=>row(label,f(wall[k].ms,3),f(cpu[k].cpu,3),f(wall[k].inTask,3),
    cpu[k].crossed+'/'+cdp.runs)).join('\n');
  const spanRows=trace.rows.map(r=>row(r.n,r.runs,f(r.stages.window.ms),f(r.stages.window.cpu),f(r.ordinary),f(r.thread),
    r.stages.explicitLastScanWait.crossed+'/'+r.runs,r.stages.window.crossed+'/'+r.runs,r.stages.explicitFirstGraphWait.crossed+'/'+r.runs)).join('\n');
  const pauses=full.rows.map(r=>row(r.n,range(r.scanTurns,0),f(r.activeScanWait),f(r.stages.explicitLastScanWait.ms),
    f(r.stages.explicitFirstGraphWait.ms))).join('\n');
  const changes=full.cells.filter(x=>x.label.endsWith('/Windows')).sort((a,b)=>a.label.localeCompare(b.label,'en',{numeric:true})).map(x=>{
    const [,add]=x.label.split('/'),other=full.cells.find(v=>v.label===x.label.replace('Windows','Android'));
    for(const k of ['bytes','counts','changed','indexes'])if(JSON.stringify(x[k])!==JSON.stringify(other[k]))throw Error(x.label+' '+k);
    return row(x.n,'+'+add,x.counts.validated,x.counts.created,x.counts.frozen,
      x.changed.locator+' / '+x.changed.predecessor+' / '+x.changed.assistantSeq,
      x.bytes.validated,x.bytes.created,x.indexes.reused+' / '+x.indexes.created);
  }).join('\n');
  const drift=Math.max(...trace.samples.map(r=>r.drift));
  const samples=trace.samples.filter(s=>s.n===4000);
  const spans=samples.map(s=>s.probes.edges);
  const entered=spans.filter(edges=>edges.find(e=>e[0]==='scanTail')[4]===edges.find(e=>e[0]==='preparePause')[4]).length;
  const front50=full.samples.filter(s=>s.profile&&s.cycle>=0&&s.n===4000).filter(s=>{
    const t=Object.fromEntries(s.probes.edges.map(e=>[e[0],e[1]]));
    return Number(f(t.loop-t.scanTail,2))>=50;
  }).length;
  const check=positive.filter(x=>x.name==='state');
  return `# 第十五轮 · 旧楼重绑定所在任务的耗时拆解

2026-12-25　[作者建议](${scope.source}) · [第十四轮](ROUND14.md) · [分段、任务编号和样本数据](measurements-round15.json)

## 结论

**4,000 楼时，旧楼的复制、重绑定、校验与落位用时 ${st("validated")} ms，占所在长任务的 ${f(big.oldShare)}%。** ${big.top}/${big.runs} 次该任务都是整轮最长。原构建与计时构建最长任务中位数为 ${f(big.oldPeak,1)} 和 ${f(big.peak,1)} ms，整轮配对变化为 ${pct(big.deltaPct)}。本轮对照用于估计计时影响。上轮 129 ms 来自另一批样本，不用作本轮配对基线。

- 循环前 ${st("before")} ms，四次候选匹配合计 ${st("allMatches")} ms，输入快照 ${st("snapshot")} ms。循环后 ${st("after")} ms，其中前缀投影 ${st("project")} ms、索引及键 ${st("indexAndKeys")} ms、检查点输入指纹 ${st("fingerprints")} ms。逐次扣掉旧楼校验交集，所在任务其余工作中位数 ${f(big.other)} ms，分散在循环两侧。
- 独立跟踪 ${entered}/${cdp.runs} 次从首扫末次恢复直到准备验图首次请求让行都在同一普通任务。窗口墙钟 ${f(cpu.window.ms)} ms、主线程 CPU ${f(cpu.window.cpu)} ms，旧楼段 CPU ${f(cpu.validated.cpu)} ms。1,000 楼主矩阵未检出长任务，另行跟踪中有 ${trace.rows[1].detected}/${trace.rows[1].runs} 次检出，接近边界时应分开看。
- 旧楼段范围 ${range(big.oldRange,2)} ms，循环前范围 ${range(big.beforeRange,2)} ms，其中 ${front50}/${big.runs} 次按 0.01 ms 精度已达 50 ms。旧楼段可独立验证分批收益，但第一批仍会接上循环前的工作。下一轮建议单独对照顺序完成 64 / 128 / 256 楼再让行，首批和尾批分别测量，留意让行后的完整性检查成本。未启动分批。

## 主矩阵与计时开销

原构建复核第十四轮浏览器包摘要。本轮只在测试构建增加计时和计数，没有新让行、缓存或校验捷径。H＋16 写入，验图每批 128 条，装配由两组累计完成 128 条触发让行。在途记录还能加入同一批，本轮沿用上一轮实际完成序列。

同一台 Windows 机器，无头 Edge ${scope.engine}，Android 360×751 触摸视口与 Windows 1280×720 桌面视口。起点 500 / 1,000 / 2,000 / 4,000 楼，各新增 5 或 128 楼。每个组合交错运行原构建与计时构建各三次。主矩阵 ${full.main} 次，另有 ${full.warm} 次预热、共用档 ${qa.main} 次、独立 CPU 跟踪 ${trace.main} 次，合计 ${counts.count} 次。

单位 ms，各列独立取中位数。整轮变化按相同端、起点、追加量和轮次逐对计算再取中位数。最长任务取登记期间开始的浏览器 longtask。— 表示未检出或路径未执行，未作零时长处理。循环包含旧楼和新楼。相交次数为计时组中检出与旧楼校验相交的长任务的登记次数。

| 起点 | 对数 | 原整轮 | 计时整轮 | 配对变化 | 原循环 | 计时循环 | 配对差值 | 原最长 | 计时最长 | 相交次数 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
${curves}

## 任务边界

观察窗口从首扫最后一次主动让行恢复开始，至准备验图第一次主动让行请求为止。循环前包含首扫余段和进入 seal 前的检查。循环后包含前缀投影、索引、检查点、准备验图的首批工作。窗口时长与浏览器报告的整条长任务边界、精度不同。

| 起点 | 循环前 | 旧楼重绑定 | 新楼创建 | 循环后 | 窗口 | 相交长任务 | 相交且最长 |
|---|---:|---:|---:|---:|---:|---:|---:|
${growth}

### 4,000 楼逐端对照

| 模拟端 | 追加 | 对数 | 循环前 | 旧楼 | 新楼 | 循环后 | 原最长 | 计时最长 | 整轮配对变化 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
${profile}

### 主线程与实际任务切换

独立跟踪用渲染主线程的 ThreadControllerImpl::RunTask 归属每一个时间标记。通过同一线程 [tts 时间戳](https://github.com/google/perfetto/blob/main/src/trace_processor/importers/json/json_trace_parser.cc#L168-L172) 的差值估算 CPU，包含计时成本，未计后台摘要线程。各段标记的浏览器与 JS 墙钟最大偏差 ${f(drift,4)} ms。任务切换按边界实际所在的任务编号判断，不能由 await 个数推算。

| 起点 | 样本 | 窗口墙钟 | 窗口 CPU | 旧楼所在普通任务 | 该任务 CPU | 扫描末次切换 | 窗口内部切换 | 准备验图首次切换 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
${spanRows}

主动等待按原有调度器请求至恢复计。首扫全部等待包含其中最后一次，首扫末次和准备验图首次均在上述窗口外。窗口内部未新增主动让行。墙钟减去 CPU 不等同主动等待。

| 起点 | 首扫让行次数 | 首扫全部等待 | 首扫末次 | 准备验图首次 |
|---|---:|---:|---:|---:|
${pauses}

## 4,000 楼分项

墙钟和交集来自主矩阵，CPU 和跨任务次数来自另行跟踪。交集只计入该段与覆盖旧楼校验的最长相交任务的重叠部分。跨度很短时两套样本的中位数可能有差异。分项不含少量进入、返回和标记间开销，不能用各列中位数相加还原某一次登记。

| 工作 | 墙钟 | 主线程 CPU | 长任务交集 | 跨任务次数 |
|---|---:|---:|---:|---:|
${byStage}

## 数量、真实变化和覆盖范围

按每条输出楼层 JSON 的 UTF-8 字节数累加，在计时结束后统计，未计入数组标点。两端、三轮的结构与字节都一致。仅比较定位字段 messageIndex、swipeId、selectedSwipeIndex、前驱标识和 assistantSeq。其余字段及校验仍由原路径处理，三个计数不能作为跳过校验的依据。

| 起点 | 追加 | 旧楼校验 | 新建 | 冻结 | 定位 / 前驱 / 序号变化 | 旧楼字节 | 新楼字节 | 索引沿用 / 新建 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
${changes}

纯追加矩阵每次保留与起点数量相同的楼层记忆。无冻结楼、实体记录、状态增量或状态基线，因此冻结沿用和 currentState 重放没有可报告的高楼层计时。即使实体列表为空，实体边界投影仍要处理相关楼层数据。过滤与投影的结果只能代表这类输入。

另用 Node 在两个模拟端各做四对短档检查，对照与计时构建的根、检查点、版本和完整冷读摘要逐一相同。以下为路径核对，不计入主矩阵。

- 前插用户消息使 12 个旧楼的定位改变。中插助手楼使 10 个定位、1 个前驱、10 个序号改变。
- 迁移样本的 12 个冻结楼均沿用原对象，另建 5 楼。冻结段单次 ${f(positive.find(x=>x.platform==="Android"&&x.name==="frozen").paths[0].ms,3)} ms（Android 模拟）、${f(positive.find(x=>x.platform==="Windows"&&x.name==="frozen").paths[0].ms,3)} ms（Windows 模拟）。
- 6 楼状态档另建 5 楼，保留 1 条状态增量、2 个实体和基线，实际执行 currentState 重放。重放窗口单次 ${check.map(x=>x.platform+" 模拟 "+f(x.durations.replayWindow,3)+" ms").join("、")}。分别创建起点时曾出现完整冷读摘要不同，在原构建独立生成两份也能复现，差异限于创建、更新、编译、开始、封存时间和两项预检耗时。正式对照按端共用同一份合成起点，保留所有字段后再比较。

## 验证范围

- 主矩阵、独立跟踪、预热和共用档共 ${counts.count} 次登记。逐次核对根、checkpoint、独立冷读可达图摘要、根版本、三次验图输入与摘要数、H＋16 写入序列、装配实际完成数和复制字节。同一输入均与第十四轮一致，冷读无写入。
- 复测两端 120 组中断，均无中断阶段根写入，重开恢复成功。16 组队列与版本冲突、8 组异常分类、4 对临时副本故障、16 组验图顺序与隔离、51 组装配调度、20 项定向校验、41 组扫描、200 组混合变更和 32 组登记中变更通过。
- 另通过 ${data.safety.pass} 项存储安全和 ${data.adjacent.pass} 项相邻回归，包括旧档、独立导出、分支继承、迁移和原生 ST 风格存储回退。TT-QA v1 校验 11 份文件和六份起点。CHAT-01、CHAT-04 数据层、STORE-01、STORE-02、PERF-01 追加部分使用合成数据。24 / 360 条消息的共用档仅有 12 / 180 个助手楼，单列 ${qa.main} 次浏览器检查，沿用上轮共用档的 8 条验图，装配仍由 128 条触发。
- [TT 2.5.1](https://github.com/Darkatse/TauriTavern/releases/tag/v2.5.1) 稳定版涉及扩展来源确认和 Agent 记录修复。[扩展存储](https://github.com/Darkatse/TauriTavern/blob/v2.5.1/docs/API/Extension.md#L283-L288) 没有跨键事务。[原生 ST 1.20.1](https://github.com/SillyTavern/SillyTavern/releases/tag/1.20.1) 仅测模拟回退。本机实际宿主版本未确认。
- 未测 TT 或 ST 实例、真机前台交互、宿主桥、物理磁盘、真实同步、功耗和 413。未更改生产插件、TT、默认值、存储格式、索引算法或正文摘要复用策略。现有同步共存峰值风险仍在。

## 数据与复现

measurements-round15.json 中 archives.full 是正式及预热样本，archives.trace 为独立跟踪，archives.qa 为共用档。rows 为按起点汇总，cells 再区分追加量与模拟端。samples 中每个 probes.edges 按 scope.edgeColumns 排列，包含相对登记起点时间、墙钟、与各条 longtask 的交集以及独立样本的任务编号和 CPU。编号只在本次样本内有效。时间窗口从 scanTail 至 preparePause，resumed 是首次准备验图让行的恢复点。taskTrace 留存首扫末次让行前后至准备验图首次恢复的相关普通任务。

在 experiment/tt-page-peak-25 的 experiments/tt-cow 目录执行，基础提交 76ffcdd 加保留的实验改动。Node ${scope.node}，已有 Vite、Playwright。TT_FIXTURE_ROOT、PLAYWRIGHT_ENTRY 和 CHROMIUM_PATH 沿用前轮。$old 指向六份合成副本，$p 和 $out 指向新建的空数据和报告目录。按顺序执行并逐项检查退出码。

~~~powershell
node browser15.mjs "$old" "$p/qa.jsonl" qa
node browser15.mjs "$old" "$p/full.jsonl" full
node browser15.mjs "$old" "$p/trace.jsonl" trace
node --import ./loader14.mjs state15.mjs "$p"
node --import ./loader14.mjs cases15.mjs "$old" "$p/baseline.json" baseline
node --import ./loader15.mjs cases15.mjs "$old" "$p/positive.json" "$p/baseline.json"
node --import ./loader15.mjs category14.mjs "$old" "$p/category.json"
node --import ./loader15.mjs stress14.mjs "$p/stress.json"
node --import ./loader15.mjs cases14.mjs "$old" "$p/short.json"
node --import ./loader15.mjs cases14.mjs "$old" "$p/mid.json" mid
node --import ./loader15.mjs ownership14.mjs "$old" "$p/ownership.json"
$env:LAB13_LIMIT="8"
$env:LAB14_BUDGET="8"
$env:LAB11_COMPARE="1"
node --import ./loader15.mjs cases11.mjs "$old" "$p/prefix.json"
$env:LAB11_COMPARE="0"
$env:LAB13_BODY="1"
node --import ./loader15.mjs cases12.mjs "$old" "$p/previous.json"
$env:LAB13_BODY=$null
$env:QQJ_TEST_PACKED="1"
$env:QQJ_LAB_MODE="runsHot"
node --import ./loader15.mjs --test --test-concurrency=1 --test-reporter=spec round8.test.mjs round7.test.mjs round6.test.mjs round5.test.mjs *> "$p/safety.log"
$env:QQJ_TEST_PACKED=$null
$env:QQJ_LAB_MODE=$null
node --import ./loader15.mjs --test --test-concurrency=1 --test-reporter=spec ../../tests/v3-foundation.test.mjs ../../tests/chat-memory-migration.test.mjs ../../tests/v3-chat-fork.test.mjs ../../tests/memory-transfer-graph.test.mjs ../../tests/memory-transfer.test.mjs *> "$p/adjacent.log"
node summarize15.mjs "$p" "$out"
~~~
`;
}
