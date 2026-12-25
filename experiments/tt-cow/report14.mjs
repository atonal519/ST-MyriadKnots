// Render only verified in-memory comparisons. Keep headline, paired changes,
// and the long tasks overlapping storage distinct.
export function report14(data){
  const {archives:{full,trace,qa},scope,counts,safety,adjacent,cases,short,mid,stress,ownership}=data;
  const f=(v,d=1)=>v==null?'—':v.toFixed(d);
  const pct=v=>v==null?'—':(v>0?'+':'')+v.toFixed(Math.abs(v)<0.1?2:1)+'%';
  const span=r=>!r?'—':r[0]===r[1]?String(r[0]):r.join('–');
  const budget=r=>r.budget||'原调度';
  const row=(...arr)=>'| '+arr.join(' | ')+' |';
  const top=full.rows.filter(r=>r.n===4000);
  const control=top[0],pick=top.find(r=>r.budget===128);
  const cpu=r=>trace.rows.find(v=>v.budget===r.budget).assemblyCpu;
  const countsBy=key=>top.slice(1).map(r=>r[key]).join(' / ');
  const byAppend=full.cells.filter(r=>r.n===4000&&r.label.endsWith('/128')).sort((a,b)=>a.label.localeCompare(b.label,'en',{numeric:true}));
  const table=full.rows.map(r=>row(r.n,budget(r),r.tasks+'/'+r.runs,f(r.longest),f(r.maxLongest),
    r.withAssembly+'/'+r.runs,f(r.assemblyTask),f(r.ms),r.budget?pct(r.deltaPct):'—')).join('\n');
  const detail=top.map(r=>row(budget(r),span(r.turns),f(r.assembly),f(r.wait,2),f(r.firstWait,2),f(cpu(r)),
      f(r.maxSegment,2),f(r.peakSegment,2),r.touchesRebind+'/'+r.runs,f(r.rebindTask))).join('\n');
  const flow=byAppend.map(r=>{
    const [,add,profile]=r.label.split('/'),c=full.cells.find(v=>v.label==='4000/'+add+'/'+profile+'/0');
    return row(profile,'+'+add,r.runs,f(c.longest)+' → '+f(r.longest),r.shorter+'/'+r.pairs,
      f(c.assembly)+' → '+f(r.assembly),f(c.ms)+' → '+f(r.ms),pct(r.deltaPct));
  }).join('\n');
  const kinds=top.slice(1).map(r=>{
    const b=r.allWorkers;
    return row(r.budget,b.batches+'/'+r.closed.batches,span(b.records),span(b.floors),span(b.memories),
      span(b.floorsBytes),span(b.memoriesBytes),span(b.combined));
  }).join('\n');
  const copies=byAppend.map(r=>{
    const [,add,profile]=r.label.split('/');
    const s=full.samples.find(s=>s.key===r.label&&s.cycle===0);
    const tail=s.batches.at(-1);
    const final=tail[9]==='tail'?tail.slice(0,4):['—','—','—','—'];
    return row(profile,'+'+add,span(r.turns),span(r.copies.floors),span(r.copies.memories),
      final[0]+' / '+final[1],final[2]+' / '+final[3]);
  }).join('\n');
  const revisions=[...new Set(ownership.map(x=>x.test.diagnostic))].join('、');
  const audit=data.byteAudit;
  const spreads=audit.checks.map(c=>{
    const group=full.samples.filter(s=>s.cycle>=0&&s.key.startsWith(c.key+'/'));
    const volumes=group.map(s=>s.io.bytes);
    return Math.max(...volumes)-Math.min(...volumes);
  });
  const maxSpread=Math.max(...spreads);
  const auditSpread=Math.max(...audit.checks.map(c=>c.spread));
  const totalBatches=full.samples.filter(s=>s.cycle>=0).reduce((n,s)=>n+s.batches.length,0);
  const traceDrift=Math.max(...trace.samples.map(s=>s.drift));
  const examples=top.map(r=>row(budget(r),...r.graphs.map(g=>f(g.wall)),f(r.rebind),f(r.assembly),f(r.ms))).join('\n');
  return `# 第十四轮 · 存储侧楼层和记忆共用装配让行

2026-12-25　[作者建议](${scope.source}) · [第十三轮基线](ROUND13.md) · [逐批记录与对照数据](measurements-round14.json)

## 结论

4,000 楼时，按 128 条触发装配让行，最长任务中位数从 **${f(control.longest)} 降至 ${f(pick.longest)} ms**，${pick.shorter} / ${pick.pairs} 对缩短，配对中位变化 ${pct(pick.taskDeltaPct)}。装配墙钟从 ${f(control.assembly)} 变为 ${f(pick.assembly)} ms，整轮登记从 ${f(control.ms)} 变为 ${f(pick.ms)} ms，配对中位变化 ${pct(pick.deltaPct)}。本轮主要衡量主线程连续占用。

原调度 ${control.withAssembly} / ${control.runs} 次检出了与装配相交的长任务。64 / 128 / 256 条触发时分别有 ${countsBy('withAssembly')} 次检出，最长任务中位数为 ${top.slice(1).map(r=>f(r.longest)).join(' / ')} ms。三档共 ${top.slice(1).reduce((s,r)=>s+r.touchesRebind,0)} / 48 次最长任务与旧楼重绑定相交。128 条档中重绑定本身为 ${f(pick.rebind)} ms，覆盖它的任务为 ${f(pick.rebindTask)} ms，不能把整段时间都算在重绑定函数上。

建议下轮暂保留 **H＋16 写入、验图每批 128 条、装配累计 128 条触发让行** 作为对照。128 和 256 条最长任务中位数相同，128 条下最慢一批的中位数为 ${f(pick.maxSegment,2)} ms，256 条为 ${f(top[3].maxSegment,2)} ms。256 条的让行次数更少。现有测量不足以确定真机最佳档位，下一步等作者评审是否先拆解旧楼重绑定所在的完整任务。

## 对照条件

- 隔离分支 experiment/tt-page-peak-25，基础提交 76ffcdd，保留前轮本地改动。仅在合成构建中给存储侧装配增加让行。继续使用有界扫描前缀、H＋16 写入、每批 128 条验图。复制、正文摘要、旧楼重绑定、索引、独立验图和根 CAS 保持原路径。
- 同一台 Windows 机器，无头 Edge ${scope.engine}。Android 为 360×751 触摸模拟，Windows 为 1280×720 桌面模拟。各起点新增 5 / 128 楼，四种调度在同一端、同一追加量下轮换首位，各跑四次。每次从同一合成副本启动，再用独立读取端冷读。
- 正式矩阵 ${full.main} 次，另有 ${full.warm} 次预热、${qa.main} 次共用档登记、${trace.main} 次独立跟踪，共 ${counts.count} 次。只用正式矩阵计算墙钟和浏览器长任务的主结果。各列独立取中位数，配对百分比先按同端、起点、追加量和轮次计算变化，再取中位数。
- [TT 2.5.1](https://github.com/Darkatse/TauriTavern/releases/tag/v2.5.1) 正式版涉及扩展来源确认和 Agent 记录修复。[扩展存储接口](https://github.com/Darkatse/TauriTavern/blob/v2.5.1/docs/API/Extension.md#L283-L288) 按单文件发布，没有跨键事务。[原生 ST 1.20.1](https://github.com/SillyTavern/SillyTavern/releases/tag/1.20.1) 仅验证无 TT 能力回退和原生风格后端。本机实际使用的宿主版本未确认。

## 最长任务和整轮登记

单位 ms。检出数为浏览器在登记窗口内开始的 longtask 样本数，每次登记只取最长一条。装配相交列单独统计至少有一条长任务与装配窗口相交的登记次数，取相交任务的完整时长。未检出时以 — 表示，不按 0 ms 计算。

| 起点 | 触发条数 | 检出 | 最长中位 | 样本最大 | 装配相交 | 相交任务中位 | 整轮 | 整轮配对变化 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
${table}

### 4,000 楼，每完成 128 条触发一次让行

| 模拟端 | 追加 | 配对数 | 最长任务 | 缩短 | 装配墙钟 | 整轮墙钟 | 整轮配对变化 |
|---|---:|---:|---:|---:|---:|---:|---:|
${flow}

## 装配耗时拆解

4,000 楼，单位 ms。让行间隔从最后一个在途任务加入到主线程恢复为止，已经剔除达到条数后仍在完成的复制和落位。间隔包括其他并行组的工作，例如索引处理。单批用时从本批开始到最后一条落位计，尾段计至装配结束。CPU 取额外跟踪的渲染主线程 [tts](https://github.com/google/perfetto/blob/main/src/trace_processor/importers/json/json_trace_parser.cc#L168-L172) 差值，涵盖完整装配窗口内其他并行组、检查和标记。它与主矩阵墙钟来自不同样本，不能相加。独立样本每档 4 次，两套墙钟最大差异 ${f(traceDrift,4)} ms。

| 触发条数 | 让行次数 | 装配墙钟 | 让行间隔合计 | 首次间隔 | 装配窗口 CPU | 最慢单批中位 | 单批最大 | 最长任务覆盖重绑定 | 重绑定相交任务 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
${detail}

| 触发条数 | 准备验图 | 提交前验图 | 存储验图 | 旧楼重绑定 | 装配 | 整轮 |
|---|---:|---:|---:|---:|---:|---:|
${examples}

## 每批完成的记录和复制量

楼层、记忆各自保留 16 个 worker，原索引和结果数组各自独立。按完成读取、确认副本复制和落位的总数触发让行。每次装配只保留一个在途 Promise，后到的 worker 等它恢复后再领取下一条。延续 MessageChannel 和每八次一次计时器，缺少通道时用计时器。两类记录都在落位后记录副本引用，计时结束再核对大小，原调度也使用相同的计数探针。

两组共 32 个在途位置。触发后最多还会有 31 条记录加入本批。下表仅统计 4,000 楼时恰好再有 31 条加入的批次，分母为全部触发让行的批次。实际完成数与触发条数分开列。没有用字节阈值干预调度。

| 触发条数 | 31 条加入的批次 | 实际完成 | 楼层条数 | 记忆条数 | 楼层字节 | 记忆字节 | 合计字节 |
|---|---:|---:|---:|---:|---:|---:|---:|
${kinds}

128 条档共有 ${pick.closed.batches} 批达到触发线，每批实际完成 ${span(pick.closed.records)} 条，复制合计 ${span(pick.closed.combined)} B。两组同时活跃时，${pick.allWorkers.batches} 批各完成 159 条。其他批次随其中一组先结束而变短。全程只按条数调度。

128 条触发时，以下各行列出整次装配的复制字节，另取首轮最后不足触发条数的一批。最后一批已让行时尾批留空。

| 模拟端 | 追加 | 让行次数 | 楼层总字节 | 记忆总字节 | 尾批楼层 / 记忆 | 尾批字节 楼层 / 记忆 |
|---|---:|---:|---:|---:|---:|---:|
${copies}

每条复制的 data 对象在计时结束后按 JSON UTF-8 计数，不含数组分隔符。逐项核对了两组的条数、复制总字节与存储验图输入。正式矩阵的 ${totalBatches} 个批次含原调度整批和不足一批的尾段。数据文件 scope.batchColumns 给出每列含义，archives.full.samples、archives.qa.samples、archives.trace.samples 均保留逐批记录。

## 模拟写入量的差异

主矩阵同一输入的累计写入量最大相差 ${maxSpread} B。检查点头包含后端生成的 generationId、createdAt、updatedAt。压缩后使用 Base64 表示，编码长度按 4 字节变化。为核实差异来源，另外在相同的模拟端、起点及追加量下分别跑原调度和 128 条档，共 ${audit.samples.length} 次，只做字节核对，未混入性能统计。

复测时逐笔记录写入长度，冷读通过后才在解压的观察副本上去掉这三个字段。每组其余内容摘要相同，复测组内原始大小最大差为 ${auditSpread} B。逐笔扣除检查点头的 Base64 长度后，写入大小完全相同。原始计时样本未逐笔解压，不能据此推断每次原始差值的具体字段。此差异与装配中逻辑复制量分开统计。明细见 byteAudit。

## 正确性与边界

- PASS　计时及共用档 ${counts.count} 次登记都只提交一次根，预期版本与提交版本正确。逐次核对上一轮根、checkpoint 和独立冷读可达图摘要，三个阶段的校验输入、摘要次数、验图批数相同。各组读写次数、删除次数、逻辑复制字节和写入批量一致，无冷读写入。
- PASS　两端短档 ${short.interrupted.length} 组中断，覆盖准备验图、提交前验图、装配和存储验图。长档另测 ${mid.interrupted.length} 组装配中断，按正式档位在 365 条中完成 159 或 318 条时触发。包括排队取消、直接取消、切档、宿主和聊天引用变化、根版本更新、改正文、切回复、输入见证改变、排除变化、追加和楼标改变。中断阶段均无根写入，旧图冷读不变，重开后恢复登记。让行恢复后核对 signal、操作、会话、宿主、预期版本，提交前保留完整见证核对。
- PASS　${short.success.length+mid.success.length} 组普通队列、计时器、同一结果抢先提交和不同根版本冲突。观察到 409 后回读胜出者，同一结果不补写，版本更新时重新运行三次验图与装配。仍按根版本 CAS 发布。
- 长档测试最初沿用了短档必经第八次让行的断言。实际长档按 128 条分批时，每次验图只让行 5 次，装配让行 2 次。修正测试后逐次检查各阶段独立计数，短档仍须触发第八次计时器，另测强制计时器回退。重跑通过，计时构建未变。
- PASS　${data.category.length} 组既有异常保持原分类。另有 ${ownership.length} 对临时副本故障，改动复制后的正文或记忆归属都由独立验图拒绝，错误为 ${revisions}。同一实例重试时读到完好副本，最终冷读与对照一致。
- PASS　${stress.length} 组调度检查，含不等速、单组为空、两组乱序报错、操作和版本变化、并发取消隔离。原读取循环会保留先完成的异常。按本轮建议，分批路径停止为出错的组分派新记录，等在途读取结束后按组内原序号报告最早错误。跨组仍按原先的组顺序。多条并发报错时，具体命中的记录可能与旧调度不同。
- PASS　另含 ${short.validation.length} 组验图顺序及隔离、${data.previous} 项定向检查、${cases.scanner} 组扫描、${cases.stress} 组混合变更、${cases.operations} 组登记中变更、${safety.pass} 项存储安全和 ${adjacent.pass} 项相邻回归，覆盖分支、迁移、导入导出和原生 ST 风格回退。
- TT-QA v1 的 11 份文件和六份合成起点已核验。使用 CHAT-01、CHAT-04 数据层、STORE-01、STORE-02 和 PERF-01 的追加部分。共用档 24 / 360 条消息有 12 / 180 条助手楼，另用小批量触发短档调度。共用档的浏览器验图批量为 8 条，装配用原调度、8 和 128 条，单列结果。
- NOT RUN　未接入 TT 或原生 ST 实例、磁盘后端、实际同步、聊天、模型或前台交互。确认副本逻辑字节不能用于推算物理读写、桥等待、内存占用、发热或同步流量。共存峰值和 413 风险仍待解决。未改动 TT、正式插件、存储格式或默认参数。

## 复现

在 experiments/tt-cow 下使用 Node ${scope.node} 与已有 Vite、Playwright，沿用上轮 TT_FIXTURE_ROOT、PLAYWRIGHT_ENTRY 和 CHROMIUM_PATH。$old 指向第十轮六份合成副本，$p 与 $out 分别指向新的空数据和报告目录。逐项检查退出码，计时与其他回归分开运行。

~~~powershell
node browser14.mjs "$old" "$p/qa.jsonl" qa
node browser14.mjs "$old" "$p/full.jsonl" full
node browser14.mjs "$old" "$p/trace.jsonl" trace 4000
node bytes14.mjs "$old" "$p/bytes.json"
node --import ./loader14.mjs category14.mjs "$old" "$p/category.json"
node --import ./loader14.mjs cases14.mjs "$old" "$p/short.json"
node --import ./loader14.mjs cases14.mjs "$old" "$p/mid.json" mid
node --import ./loader14.mjs ownership14.mjs "$old" "$p/ownership.json"
node --import ./loader14.mjs stress14.mjs "$p/stress.json"
$env:LAB13_LIMIT="8"
$env:LAB14_BUDGET="8"
$env:LAB11_COMPARE="1"
node --import ./loader14.mjs cases11.mjs "$old" "$p/prefix.json"
$env:LAB11_COMPARE="0"
$env:LAB13_BODY="1"
node --import ./loader14.mjs cases12.mjs "$old" "$p/previous.json"
$env:LAB13_BODY=$null
$env:QQJ_TEST_PACKED="1"
$env:QQJ_LAB_MODE="runsHot"
node --import ./loader14.mjs --test --test-concurrency=1 --test-reporter=spec round8.test.mjs round7.test.mjs round6.test.mjs round5.test.mjs *> "$p/safety.log"
$env:QQJ_TEST_PACKED=$null
$env:QQJ_LAB_MODE=$null
node --import ./loader14.mjs --test --test-concurrency=1 --test-reporter=spec ../../tests/v3-foundation.test.mjs ../../tests/chat-memory-migration.test.mjs ../../tests/v3-chat-fork.test.mjs ../../tests/memory-transfer-graph.test.mjs ../../tests/memory-transfer.test.mjs *> "$p/adjacent.log"
node summarize14.mjs "$p" "$out"
~~~
`;
}
