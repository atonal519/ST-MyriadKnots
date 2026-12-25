const number=(v,d=1)=>v==null?'—':v.toFixed(d);
const pct=v=>v==null?'—':number(v)+'%';
const labels={prepare:'准备验图',pre:'提交前验图',store:'存储验图'};
const stage=k=>labels[k]??k;
const range=([lo,hi])=>lo===hi?String(lo):lo+'–'+hi;
const col=(headers,rows)=>['| '+headers.join(' | ')+' |','|---|'+'---:|'.repeat(headers.length-1),
  ...rows.map(row=>'| '+row.join(' | ')+' |')].join('\n');
const where=(source,n,limit)=>source.rows.find(r=>r.n===n&&r.limit===limit);
const peak=x=>x.tasks===x.runs?number(x.longest):x.tasks+' / '+x.runs+' 检出';
const label=(s)=>{const [,add,size,platform]=s.split('/');return platform+' H＋'+size+' · +'+add;};
const graphTable=(source,cpu,limit)=>{
  const rows=[];
  for(const size of [0,limit]){
    const x=where(source,4000,size),y=where(cpu,4000,size);
    for(const [i,p] of x.phases.entries()){
      const c=y.phases[i];
      rows.push([(size||'原调度')+' · '+stage(p.phase),range(p.turnRange),number(p.wall),number(p.queue,2),
        number(c.cpuActive),size?number(c.batchCpu):'—',number(p.largestBatch),number(p.longestIfReported),
        number(p.longestInsideIfReported),p.taskReported+'/'+x.runs]);
    }
  }
  return col(['每批上限与阶段','批数','图墙钟','让行等待','主线程 CPU¹','批内 CPU¹','最慢单批','重叠任务','其中验图','有记录'],rows);
};
export function report13(d){
  const {full,confirm,trace,proof,qa}=d.archives,pick=d.pick;
  const x=where(full,4000,pick),old=where(full,4000,0),y=where(confirm,4000,pick),control=where(confirm,4000,0);
  const main=[full,confirm],cells=main.flatMap(set=>set.cells.filter(s=>s.n===4000&&s.limit===pick)
    .map(s=>[s,set.cells.find(t=>t.label===s.label.slice(0,s.label.lastIndexOf('/')+1)+'0')]));
  const data=[];
  for(const n of [500,1000,2000,4000])for(const limit of [0,64,128,256]){
    const r=where(full,n,limit);
    data.push([n+' · '+(limit||'原调度'),r.runs,number(r.ms),limit?pct(r.deltaPct):'—',peak(r),number(r.maxLongest),
      number(r.graphWait,2),range(r.phases[0].turnRange),number(where(trace,n,limit).phases.reduce((v,p)=>v+p.cpuActive,0))]);
  }
  const batches=[];
  for(const a of [5,128]){
    const v=trace.samples.find(t=>t.key.startsWith('4000/'+a+'/')&&t.key.endsWith('/'+pick));
    const g=v.series[0];
    for(const [kind,name] of [['memories','记忆'],['floors','楼层'],['indexes','索引']]){
      const b=g.batches.filter(row=>row[0]===kind);
      const all=b.filter(r=>r[2]===pick);
      const bytes=all.map(r=>r[3]);
      batches.push(['+'+a+' · '+name,g.inputs[kind].count,b.length,all.length,bytes.length?range([Math.min(...bytes),Math.max(...bytes)]):'—',
        b.at(-1)[2]===pick?'—':b.at(-1)[2],b.at(-1)[2]===pick?'—':b.at(-1)[3]]);
    }
  }
  return [
    '# 第十三轮 · 三次验图分批让行',
    '2026-12-25　[本轮建议]('+d.scope.source+') · [第十二轮定位](ROUND12.md) · [分组结果与逐批数据](measurements-round13.json)',
    '仅隔离构建试验。保留 H＋16、H＋32 写入对照和登记内有界扫描前缀。验证批量与写入批量相互独立。未修改插件源码、实际默认值、TT 宿主、记录装配、复制、校验规则、存储格式或 CAS，未新增正文摘要复用。',
    '## 结论',
    '4,000 楼，验证每批 '+pick+' 条。H＋16 最长任务中位数从 **'+number(old.longest)+' 降至 '+number(x.longest)+' ms**，'+x.shorter+' / '+x.runs+' 组缩短。H＋32 从 **'+number(control.longest)+' 降至 '+number(y.longest)+' ms**，'+y.shorter+' / '+y.runs+' 组缩短。整轮配对耗时分别变化 '+pct(x.deltaPct)+'、'+pct(y.deltaPct)+'。任务被拆开，输入规模和三次完整验图的工作量仍在。',
    '以 '+pick+' 条作为下一次对照的候选档。64 / 128 / 256 条在 4,000 楼的最长任务中位数分别为 '+[64,128,256].map(s=>number(where(full,4000,s).longest)).join(' / ')+' ms。128 条的让行次数约为 64 条的一半，同时减小了 256 条档的单批记录量。档位间的细小差距不支持断言哪档在真机最快。本次不设发布阈值。',
    'H＋16 分批后有 '+x.overlapsAssembly+' / '+x.runs+' 次最长任务覆盖了记录装配，装配本身中位数 '+number(old.assembly)+' → '+number(x.assembly)+' ms。旧楼重绑定 '+number(old.rebind)+' → '+number(x.rebind)+' ms。H＋32 对应的装配重叠为 '+y.overlapsAssembly+' / '+y.runs+' 次，装配 '+number(control.assembly)+' → '+number(y.assembly)+' ms。下一步可单独测试装配分批并保留全部复制，暂未实施。',
    '## H＋16 曲线',
    '同一台 Windows 机器，隔离无头 Edge '+d.scope.engine+'。Android 以 360×751 触摸视口模拟，Windows 以 1280×720 桌面视口模拟。每次重置同一合成副本，独立启动、登记、冷读。每个起点含两端、各新增 5 或 128 楼。4,000 楼每格轮换 3 次，其他起点各 1 次。H＋32 对照的 4,000 楼每格轮换 2 次。预热与独立计时样本单列。',
    '下表单位为 ms。耗时列分别取中位数，配对变化按相同起点、追加量、端、写入批量和轮次分别计算（分批 / 原调度 − 1）后取中位数，正数表示变慢。每次最长任务取登记内开始的浏览器 longtask 原始时长。未检出时不以零代替。CPU 合计为单独跟踪的三个阶段中位数之和。',
    col(['起点 · 每批上限','次数','整轮','配对变化','最长任务','样本最大','三图让行合计','每图批数','三图 CPU¹'],data),
    '## 4,000 楼逐端复核',
    col(['模拟端与追加量','对数','整轮原调度','整轮分批','配对变化','最长原调度','最长分批','最长配对变化'],
      cells.sort(([a],[b])=>label(a.label).localeCompare(label(b.label),'en',{numeric:true})).map(([a,b])=>
        [label(a.label),a.runs,number(b.ms),number(a.ms),pct(a.deltaPct),peak(b),peak(a),pct(a.taskDeltaPct)])),
    '## 三次验图的成本',
    'H＋16，4,000 楼',
    graphTable(full,trace,pick),
    'H＋32，4,000 楼',
    graphTable(confirm,proof,pick),
    '重叠任务表示与当次验图相交的最长浏览器长任务的完整时长，其中验图仅取它与验图的交集。有记录一列给出检出次数，缺失的样本不参加这两列中位数。最慢单批按每次最慢的完整批次再取中位数，计入摘要等待。原调度按原有整组校验，未插入批次，批内 CPU 和单批耗时不适用。',
    '¹ CPU 来自独立浏览器跟踪，未混入主矩阵。按同一渲染主线程 user timing 标记的 [tts 差值](https://github.com/google/perfetto/blob/main/src/trace_processor/importers/json/json_trace_parser.cc#L168-L172) 取[线程耗时](https://perfetto.dev/docs/analysis/stdlib-docs)，扣除各次交还任务队列到恢复期间的线程时间。包括校验前后检查和标记代价，排除后台摘要线程。批内 CPU 是其子集。让行等待由主矩阵另计墙钟。两套样本不能相加或反推纯算法自耗时。',
    '首轮独立跟踪发现一处 JS 读时与浏览器时间线偏差 2.252 ms。最初在创建标记后又读一次时钟。改用该标记自身的 startTime 后，重新采集全部独立 CPU 样本，仍要求每个批次的两套墙钟差小于 1 ms。主矩阵没有启用跟踪分支，计时构建未变。',
    '## 每批的记录与字节',
    '下表对应 4,000 楼、每批上限 '+pick+' 条。三次验图按类别独立分批。计时后对输入记录数组作 JSON UTF-8 计数，含方括号和元素分隔符。字节量反映逻辑输入，与压缩体积、磁盘流量和同步包大小口径不同。',
    col(['新增 · 类别','记录','批数','满批','满批字节范围','尾批条数','尾批字节'],batches),
    'H＋16、每批 '+pick+' 条时，'+(3*x.runs)+' 次验图中有 '+x.phases.reduce((n,p)=>n+(p.slowestKinds.indexes??0),0)+' 次最耗时的单批是索引。32 或 33 条索引整个装入一批，字节数超过单批楼层或记忆记录。批内成本与整轮峰值需要分开看。旧楼重绑定所在的完整任务中位数仍有 '+number(x.rebindTask)+' ms，记录装配所在任务为 '+number(x.assemblyTask)+' ms。',
    '原始精度计时保留在隔离输出。随附数据的 archives.trace 和 archives.proof 保存每批类别、起始索引、数量、字节、开始时刻、墙钟、等待、队列类型及线程 CPU。各档位的分组汇总见 rows 与 cells。',
    '## 实现与安全边界',
    '1. 仅在 TT 登记的完整、有界输入见证可用时分片。小输入、原生 ST、迁移、专用恢复和无法核对的前缀沿原路径。起始阶段固定当前操作、会话代次、宿主身份与聊天引用、根版本、检查点和输入见证。',
    '2. 各次验图独立创建临时数组和任务队列。记忆、实体、楼层、索引等各以完整记录为边界。楼层在批内并行，等该批所有结果和正文摘要落位，按原索引选出错误。跨记录顺序、引用和 producedRefs 核对仍在原有完整校验路径中。没有向后续调用返回半张图。',
    '3. 每批完成后用独立 MessageChannel 交还任务队列，每第八批用普通计时器。缺少 MessageChannel 的环境使用计时器。让行前后核对取消、操作、会话、宿主、根与检查点。准备和提交前验图结束及根 CAS 前再逐条比对现有前缀的输入见证。保留原有的提交前、提交后重扫。退出时关闭端口并释放分片状态。',
    '4. 存储侧先按原路径装配独立副本，再分批完整验图。预期版本 CAS 成功后才构造可达图。每个样本逐一核对第十二轮根、检查点和独立冷读图摘要，校验版本、写入批次、读写次数及冷读无写入。三图内的摘要调用数与原调度一致。',
    '5. 原扫描器在旧楼绑定变化时可能回退到完整重扫，并放弃本轮前缀。初版在原输入核对通过后仍要求旧前缀可用，导致改正文后的重试停留在 stale。修正后，在原见证核对通过的前提下重新检查分片条件。如果重扫没有保留完整前缀，余下两次验图都走原调度。原重试、错误处理和归属检查保留。',
    '## 回归与未测范围',
    '- 主矩阵 '+full.main+' 次、H＋32 复核 '+confirm.main+' 次、独立 CPU 跟踪 '+(trace.main+proof.main)+' 次、共用档 '+qa.main+' 次、预热 '+d.counts.warm+' 次，共 '+d.counts.count+' 次成功登记。TT-QA v1 的 11 份文件及第十轮六份起点摘要通过检查。涉及 CHAT-01、CHAT-04 数据层、STORE-01、STORE-02、PERF-01 追加部分。24 / 360 条消息共用档额外使用每批 8 条触发短档分片。',
    '- 2 个模拟端 × 3 个验图位置 × 12 个中断条件，共 '+d.direct.interrupted.length+' 组。包括普通任务排队取消、直接取消、切换聊天、宿主 ID 变化、聊天数组替换、采纳不同根版本、正文修改、切换回复、用户消息见证变化、排除变化、追加及楼标变化。均无根写入，原图冷读一致。重启独立读取端后重新跑完三次验图，目标根和检查点与对照一致。',
    '- 双端普通队列、纯计时器回退、同一提交胜出、其他写者先更新根版本共 '+d.direct.success.length+' 组通过。两类冲突均观察到 409 和胜出者回读。前者没有补写根，后者丢弃旧结果，三次验图重新执行一遍后以新版本提交。测试未引入跨键原子性。',
    '- '+d.direct.validation.length+' 组顺序和隔离检查覆盖同批及跨批多错误、正文变更、错误归属、前驱和引用、并发一方取消及重试。另有 '+d.previous.length+' 项前轮定向检查、'+d.cases.scanner+' 组扫描、'+d.cases.stress+' 组混合变更、'+d.cases.operations+' 组登记变更、'+d.safety.pass+' 项存储安全与 '+d.adjacent.pass+' 项基础层、分支、迁移和导入导出回归。',
    '- 初版将读回时已存在的检查点 ID 或输入见证错误误判为操作过期。修正后，先对照本次读回值检查让行期间是否变化，保留原校验器报告既有错误的优先级，最后核对操作见证。双端 '+d.errors.length+' 组错误分类与原调度一致，包含 V3_GRAPH_ROOT_MISMATCH、V3_CHECKPOINT_INVALID 和 V3_STORE_RUN_MISSING。所有正式数据均来自修正版，前期选档数据独立保留。',
    '- [TT 2.5.1 正式版](https://github.com/Darkatse/TauriTavern/releases/tag/v2.5.1) 为本轮兼容基线，涉及扩展来源确认及 Agent 记录修复。[扩展存储接口](https://github.com/Darkatse/TauriTavern/blob/v2.5.1/docs/API/Extension.md#L283-L288) 不提供跨键事务。[原生 ST 1.20.1](https://github.com/SillyTavern/SillyTavern/releases/tag/1.20.1) 仅覆盖无 TT 能力回退及原生风格后端。未连接实际 TT、原生 ST 实例、磁盘后端、真实同步、正式聊天、模型或插件 UI。不能据此判断真机前台卡顿、功耗或 413 风险改善。原有同步共存峰值风险仍在。',
    '## 复现',
    '在 experiment/tt-page-peak-25 的 experiments/tt-cow 目录，基础提交 76ffcdd 加入保留的实验改动。使用 Node '+d.scope.node+' 与已有 Vite、Playwright。TT_FIXTURE_ROOT、PLAYWRIGHT_ENTRY、CHROMIUM_PATH 沿用前轮设置。$old 指向第十轮六份合成副本，$d 和 $out 分别为新的空数据与报告目录，按顺序执行。',
    ['~~~powershell','$env:LAB13_PICK="128"',
      'node --import ./loader13.mjs category13.mjs "$old" "$d/category.json"',
      'node --import ./loader13.mjs cases13.mjs "$old" "$d/direct.json"',
      '$env:LAB13_LIMIT="8"','$env:LAB11_COMPARE="1"',
      'node --import ./loader13.mjs cases11.mjs "$old" "$d/prefix.json"',
      '$env:LAB11_COMPARE="0"','$env:LAB13_BODY="1"','node --import ./loader13.mjs cases12.mjs "$old" "$d/previous.json"','$env:LAB13_BODY=$null',
      '$env:QQJ_TEST_PACKED="1"','$env:QQJ_LAB_MODE="runsHot"',
      'node --import ./loader13.mjs --test --test-concurrency=1 --test-reporter=spec round8.test.mjs round7.test.mjs round6.test.mjs round5.test.mjs *> "$d/safety1.log"',
      '$env:QQJ_TEST_PACKED=$null','$env:QQJ_LAB_MODE=$null',
      'node --import ./loader13.mjs --test --test-concurrency=1 --test-reporter=spec ../../tests/v3-foundation.test.mjs ../../tests/chat-memory-migration.test.mjs ../../tests/v3-chat-fork.test.mjs ../../tests/memory-transfer-graph.test.mjs ../../tests/memory-transfer.test.mjs *> "$d/adjacent1.log"',
      ...['full','qa','confirm','trace','proof'].map(name=>'node browser13.mjs "$old" "$d/'+name+(['trace','proof'].includes(name)?'-aligned':'')+'.jsonl" '+name+(name==='proof'?' 4000':'')),
      'node summarize13.mjs "$d" "$out"','~~~'].join('\n')
  ].join('\n\n')+'\n';
}
