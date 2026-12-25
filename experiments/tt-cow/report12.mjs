import {graphs} from './analyze12.mjs';
const num=(n,d=1)=>n==null?'—':n.toFixed(d);
const bin=n=>n.toLocaleString('en-US');
const pct=(n,d=1)=>num(n,d)+'%';
const cell=s=>s.label.split('/').slice(2).join(' H＋')+' · +'+s.label.split('/')[1];
const wins=x=>[...graphs].map(k=>x.longestBy[k]??0).join(' / ');
const names=['准备验图','提交前验图','存储验图'];
const table=(headers,rows)=>['| '+headers.join(' | ')+' |','|---|'+'---:|'.repeat(headers.length-1),
  ...rows.map(row=>'| '+row.join(' | ')+' |')].join('\n');
export function report12(a){
  const h=a.high,m=h.medians,high=a.cells.filter(s=>s.label.startsWith('4000/')).sort((u,v)=>cell(u).localeCompare(cell(v),'en',{numeric:true}));
  const hits=a.matched.flatMap(v=>v.hits);
  const observed=hits.filter(v=>v.name);
  const prepared=graphs[0],before=graphs[1],store=graphs[2];
  const parts=['其他及提交前验图','首扫及输入快照','准备记录与验图','持久化记录','提交前重扫','commitRoot','提交后重扫'];
  const qa=a.directed.length;
  return [
    '# 第十二轮 · 高楼层登记的长任务与正文摘要',
    '2026-12-25　[作者建议]('+a.scope.source+') · [第十一轮](ROUND11.md) · [逐组数据和长任务明细](measurements-round12.json)',
    '本轮保留单次登记内有界扫描前缀，H＋16 为基线，H＋32 为对照。只在隔离构建加计时和计数。安装版行为、校验、批量、复制、TT 宿主和同步格式均保持原样。没有启用跨图摘要复用。',
    '## 结论',
    '4,000 楼共 '+h.pairs+' 对，按任务内占时最长的调用归类，**准备验图所在任务 '+(h.longestBy[prepared]??0)+' 次、存储验图所在任务 '+(h.longestBy[store]??0)+' 次、提交前验图所在任务 '+(h.longestBy[before]??0)+' 次**。未加本轮探针的最长任务中位数为 '+num(h.baselineTask)+' ms，加探针后为 '+num(h.probeTask)+' ms。两种构建采用相同前缀实现，不能将测量差解读成功能优化。',
    a.series.map(x=>'H＋'+x.size+' 有 '+(x.longestBy[store]??0)+' / '+x.pairs+' 次的最长任务落在存储验图所在段').join('，')+'。加探针后，整轮配对差为 '+pct(h.pairedDeltaPct)+'，最长任务配对差为 '+num(h.pairedTaskDelta)+' ms。后者与两条长任务之间的典型差距相近。次数反映带探针的样本，不足以判定未加探针时两段的稳定排名。',
    '准备阶段的旧楼重绑定和验图在同一任务内连续执行。存储侧先装配记录，再计算活动楼层视图、验图、提交根并构造可达结果。微任务之间存在 await，也可能连续占用主线程。只改准备阶段会留下存储侧的长任务。',
    '正文摘要的两次运行时同步工作合计 '+num(m.runtimeSync)+' ms，占整轮 '+pct(m.runtimeSyncPct,2)+'。第二次有 '+num(m["preGraph.shaSync"])+' ms  用于摘要提交及结果转换。这段任务在本轮 4,000 楼样本中没有成为最长任务。建议先评审两条长任务中的逐条校验与记录装配能否分块让行。后续若试正文摘要复用，单独建组并测量查表成本。',
    '## 实验范围与计时口径',
    '同一 Windows 机器上的隔离无头 Edge '+a.engine+'。Android 模拟 360×751 触摸视口，Windows 模拟 1280×720。浏览器只加载合成副本和内存后端。每次从相同副本启动，追加后比较一次成功登记，计时区间排除启动与冷读。切换两端、追加量、批次和探针顺序，4,000 楼每格 4 对，其中两次探针先跑。低楼层每格 1 对，仅用于确认趋势。',
    '时间单位为 ms。除计数、极值及逐次跟踪外，各项均取样本中位数。整轮配对差按每对的（探针 / 基线 − 1）计算，再取中位数。最长任务沿用第十一轮口径，取登记期间开始的浏览器 longtask 原始时长。跨越登记起点的任务单列在明细中，重叠量裁到登记内。阶段同层互斥，子区间可嵌套。所有分位数均单独计算，不能直接相加。未设发布门槛。',
    table(['起点','对数','整轮基线','整轮探针','配对差','最长基线','最长探针','准备 / 提交前 / 存储次数'],
      a.sizes.map(s=>[bin(s.n),s.pairs,num(s.baselineMs),num(s.probeMs),pct(s.pairedDeltaPct),num(s.baselineTask),num(s.probeTask),wins(s)])),
    '## 4,000 楼分端结果',
    'H＋16 和 H＋32 各有 16 对。两档基线的最长任务中位数分别为 '+num(a.series[0].baselineTask)+' / '+num(a.series[1].baselineTask)+' ms，带探针时分别为 '+num(a.series[0].probeTask)+' / '+num(a.series[1].probeTask)+' ms。',
    table(['模拟端、批次、追加','整轮基线','整轮探针','配对差','最长基线','最长探针','准备 / 提交前 / 存储次数'],
      high.map(s=>[cell(s),num(s.baselineMs),num(s.probeMs),pct(s.pairedDeltaPct),num(s.baselineTask),num(s.probeTask),wins(s)])),
    '## 六阶段与长任务归属',
    '六阶段沿用第十轮定义。提交前运行时整图校验发生在 commitRoot 之外，保留在第 0 项内，单独测量。每次主动让行都保存调用前、恢复后的时刻和当时楼序。新增 5 / 128 楼时三扫分别共让行 240 / 246 次。',
    table(['登记阶段','H＋16','H＋32','合并'],[1,2,3,4,5,6,0].map(i=>[i+' '+parts[i],...[...a.series,h].map(s=>num(s.medians['phase'+i]))])),
    '在 '+h.observed+' 条登记期间开始的长任务中，为三次验图分别选取与它重叠最多的任务。下表的覆盖率为该次验图落在同一任务内的比例。三个位置分别有 '+graphs.map(k=>h.tasksWithYield[k]).join(' / ')+' 个任务包含扫描循环主动让行的开始标记。让行结束、恢复执行的标记另计。',
    table(['调用','所在任务','验图','覆盖率','记忆逐条校验','其中记忆复制','楼层同步派发','其中结构校验','检查点校验','索引校验'],
      graphs.map((k,i)=>{const f=field=>m[k+'.'+field];return [names[i],num(f('taskMs')),num(f('ms')),pct(f('coveredPct')),num(f('mapMemories')),num(f('memoryClone')),num(f('floorDispatch')),num(f('validateFloor')),num(f('checkpointSchema')),num(f('indexSchema'))];})),
    '逐条记忆校验指 floorMemories.map(validateFloorMemory)。楼层同步派发包括逐楼校验、正文编码与提交摘要调用，止于等待 Promise.all 之前。其余同步块如下。',
    table(['区间','耗时','含义'],[
      ['旧楼重绑定',num(m.rebind),'首次新增楼创建前的连续循环'],
      ['构造检查点 / 单独校验',num(m.buildCheckpoint)+' / '+num(m.validateCheckpoint),'不含各次图内复核'],
      ['索引构建 / 最长分片',num(m.indexBuild)+' / '+num(m.shardMax),'构建为墙钟，单分片仅记同步部分'],
      ['记录装配',num(m.assemble),'多组读取和装配并行等待的总墙钟'],
      ['其中楼层 / 记忆确认副本',num(m.copyFloor)+' / '+num(m.copyMemory),'逐条 structuredClone 同步耗时合计 '+num(m.copyBoth)],
      ['活动视图 / 可达结果 / 最后刷新',num(m.activeViews)+' / '+num(m.buildReachable)+' / '+num(m.refresh),'可达结果含再次构建视图'],
      ['根 CAS',num(m.cas,2),'仅内存模拟'],
      ['投递状态 / 活动通知',num(m.publish,2)+' / '+num(m.notify,2),'通知已包含在状态投递内'],
      ['完成时复核',num(m.review),'graphReviewReason']]),
    '4,000 楼组中单次状态投递最大 '+num(h.maxPublish,3)+' ms，探针覆盖的插件模块内单次 JSON.stringify 最大 '+num(h.maxJson,2)+' ms。没有真实 UI 订阅者，也未触发用户手动导出诊断。不能据此排除其他插件、宿主或磁盘引起的开销。',
    '## 正文 SHA-256',
    '在当次 canonicalContent 的直接调用点标记，到实际 WebCrypto 提交时按输入字节计数。提交同步时间含编码、计数和派发，返回同步时间含转十六进制。把同次验图中各摘要调用至返回的区间求并集，避免并发重复相加。并集还含穿插的结构校验、微任务和等待，不能当作哈希 CPU 时间或可节省时间。',
    table(['调用','摘要区间并集','占验图','同步提交','返回转换','同步合计','占验图','占整轮'],
      graphs.map((k,i)=>{const f=field=>m[k+'.'+field];return [names[i],num(f('shaWindow')),pct(f('shaWindowPct')),num(f('dispatch')),num(f('hex')),num(f('shaSync')),pct(f('shaSyncPct')),pct(f('shaSyncRegistrationPct'),2)];})),
    '前两次运行时验图的摘要并集合计占两次验图 '+pct(m.runtimeWindowsVsGraphs)+'，占整轮 '+pct(m.runtimeWindowsPct)+'。可直接测到的同步部分分别占 '+pct(m.syncPairVsGraphs)+'、'+pct(m.runtimeSyncPct,2)+'。第三行保留存储侧独立重算。新增楼写入时的单独校验未混入三次验图。',
    '下表按每次图校验列出调用量。规范正文为实际 UTF-8 字节，其他列为登记结束后对图输入与聊天分别作 JSON UTF-8 序列化得到的逻辑大小，不能据此估算磁盘写入、内存分配或同步包大小。',
    table(['起点 + 新增','每图调用','规范正文 B','聊天 B','楼层 B','记忆 B','检查点 B','索引 B'],
      a.inputs.filter(x=>x.n>=500).sort((u,v)=>u.n-v.n||u.add-v.add).map(x=>[bin(x.n)+' + '+x.add,...[x.calls,x.canonicalBytes,x.chat,...['floors','memories','checkpoint','indexes'].map(k=>x['preparedGraph.'+k])].map(bin)])),
    '## 独立浏览器时间线复核',
    '另跑 H＋16、4,000 楼四种组合，将开始和结束标记与同一渲染主线程的浏览器时间线对齐，只留事件类型和时刻。'+observed.length+' / '+hits.length+' 个登记内开始的长任务找到对应事件。按起点差小于 1 ms、时长差小于 1.5 ms 匹配，以容纳浏览器整数毫秒取整。独立跟踪不计入上述中位数。',
    table(['模拟端、批次、追加','准备所在任务','提交前所在任务','存储所在任务'],a.matched.map(v=>[cell(v),...graphs.map(k=>{
      const z=v.hits.find(t=>t.key===k);return z?z.ms+' / '+num(z.traceMs)+' '+(z.name==='BlinkScheduler_PerformMicrotaskCheckpoint'?'微任务检查点':z.name==='ThreadControllerImpl::RunTask'?'RunTask':'待核'):'—';})])),
    '每格依次为 PerformanceObserver 与底层事件的耗时。准备和提交前的两段在扫描主动让行后继续执行。存储侧长段对应 BlinkScheduler_PerformMicrotaskCheckpoint。观察到的是主线程连续占用区间，未测实际触控响应或逐函数 CPU 自耗时。',
    '## 正确性与限制',
    '- '+a.counts.mainPairs+' 对主矩阵、'+a.counts.warmup+' 次预热、'+a.counts.qa+' 次共用档、'+a.counts.cdp+' 次独立跟踪，共 '+a.counts.compared+' 次合成登记。核对成功根 CAS 一次、预期版本递增、批次、数量、冷读无写入，以及与第十一轮逐项一致的根、检查点、可达图摘要。同组读写删除次数一致。',
    '- '+qa+' 项双端定向检查覆盖两次校验间正文变化、不同正文携带同一声明摘要、合法及非法定位、前驱、引用、归属、版本与冷读。复用声明值的用例模拟错误数据，未替换哈希函数。另检查跨起止边界任务的裁剪。',
    '- '+a.cases.scanner+' 组扫描、'+a.cases.stress+' 组混合变更、'+a.cases.operations+' 组登记变更，以及 '+a.safety.pass+' 项存储安全和 '+a.adjacent.pass+' 项基础层、迁移、分支与导入导出回归通过。已重新核对 TT-QA v1 的 11 个文件摘要，覆盖 CHAT-01、CHAT-04 数据层、STORE-01、STORE-02 和 PERF-01 追加部分。',
    '- [TT 正式版 2.5.1](https://github.com/Darkatse/TauriTavern/releases/tag/v2.5.1) 涉及扩展来源确认和 Agent 并发记录修复。[扩展存储接口](https://github.com/Darkatse/TauriTavern/blob/v2.5.1/docs/API/Extension.md#L283-L288) 没有跨键原子提交保证。[原生 ST 1.20.1](https://github.com/SillyTavern/SillyTavern/releases/tag/1.20.1) 仅用无 TT 能力的扫描回退与原生风格后端回归。没有接入正式数据、TT 真机、实际磁盘、真实同步、UI、模型或运行中的 ST。未复测 413 峰值，原有同步共存风险仍在。',
    '- 预跑时发现一处新增的计时结束标记落在循环体内，已移到循环外。该预跑未进入样本。正式对照与独立跟踪均使用相同的修正版构建，重建校验构建摘要。',
    '## 后续待评审',
    '优先讨论如何在不改变顺序、取消检查、重试和提交边界的前提下，切开记忆逐条校验、楼层派发与确认记录装配。正文复用如另做一组，只能在同一操作中按实际规范正文和清洗、格式版本匹配，保留楼层结构、定位、顺序、引用、当次指纹和存储侧独立重算。CAS 冲突、重试、切档、结束时立即清空。尚未开始下一轮。',
    '## 复现',
    '在隔离分支 experiment/tt-page-peak-25 的 experiments/tt-cow 下使用 Node '+a.scope.node+'、已有 Vite 与 Playwright。$old 指向第十轮的六份未修改合成副本，$d 为新的空输出目录，$out 为报告目录。环境变量沿用第十轮。原始计时只保存在隔离输出内。',
    ['~~~powershell','node browser12.mjs "$old" "$d/trace2.jsonl" trace','node browser12.mjs "$old" "$d/qa.jsonl" qa','node browser12.mjs "$old" "$d/full.jsonl" full',
      '$env:LAB11_COMPARE="1"','node --import ./loader12.mjs cases11.mjs "$old" "$d/cases.json"','$env:LAB11_COMPARE="0"',
      'node --import ./loader12.mjs cases12.mjs "$old" "$d/directed.json"','$env:QQJ_TEST_PACKED="1"','$env:QQJ_LAB_MODE="runsHot"',
      'node --import ./loader12.mjs --test --test-concurrency=1 --test-reporter=spec round8.test.mjs round7.test.mjs round6.test.mjs round5.test.mjs *> "$d/safety1.log"',
      '$env:QQJ_TEST_PACKED=$null','$env:QQJ_LAB_MODE=$null',
      'node --import ./loader12.mjs --test --test-concurrency=1 --test-reporter=spec ../../tests/v3-foundation.test.mjs ../../tests/chat-memory-migration.test.mjs ../../tests/v3-chat-fork.test.mjs ../../tests/memory-transfer-graph.test.mjs ../../tests/memory-transfer.test.mjs *> "$d/adjacent1.log"',
      'node summarize12.mjs "$d" "$out"','~~~'].join('\n')
  ].join('\n\n')+'\n';
}
