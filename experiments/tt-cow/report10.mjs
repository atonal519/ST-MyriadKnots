// A portable Markdown copy of the complete matrix, including overlapping windows.
const f=(v,k=1)=>v.toFixed(k),pct=x=>f(x)+'%',int=v=>v.toLocaleString('en-US');
const span=(values,fmt=f)=>[...new Set([Math.min(...values),Math.max(...values)].map(v=>fmt(v)))].join('–');
const forKeys=(rows,k,fmt=f)=>span(rows.map(v=>v[k]),fmt);
const table=(head,rows)=>[
  '| '+head.join(' | ')+' |','|---|'+head.slice(1).map(()=> '---:|').join(''),
  ...rows.map(r=>'| '+r.join(' | ')+' |')
].join('\n');
const label=r=>(r.platform==='Windows'?'Win':'安卓')+' · '+int(r.n)+' + '+r.add;
const code=s=>String.fromCharCode(96)+s+String.fromCharCode(96);
export function report({cells,comparisons,trends,counts,conditions,qa,safety}){
  const base=cells.filter(r=>r.size===16),high=base.filter(r=>r.n===4000);
  const tall=cells.filter(r=>r.n===4000);
  const trend=trends.filter(r=>r.size===16);
  const growthRatio=trend.map(t=>t.growth.scans.per1000/t.growth.commit.per1000);
  const stats128=comparisons.filter(v=>v.n===4000&&v.add===128);
  const controls=comparisons.filter(v=>v.n===4000&&v.add===5);
  const sections=[];
  const md=(...lines)=>sections.push(...lines);
  md('# 第十轮 · 高楼层登记耗时定位',
    '2026-12-25　[作者建议](https://github.com/atonal519/ST-MyriadKnots/issues/21#issuecomment-8039801888) · [第九轮](ROUND9.md) · [交互图表](ROUND10.html) · [数据和逐次结果](measurements-round10.json)',
    '## 结论',
    '**H＋16 继续作为通用基线，H＋32 保留作批量对照。** 本轮仅增加计时和计数。未改变校验、提交顺序或实际默认配置，未修改 TT 宿主。',
    '4,000 楼起步时，H＋16 的三次扫描合计占整轮 **'+forKeys(high,'scanPct')+'%**，三次图校验占 **'+forKeys(high,'graphPct')+'%**。单看第 ⑤ 段，commitRoot 占 **'+forKeys(high,'commitPct')+'%**，其中已经包含存储层那次图校验。两种统计口径有重叠。',
    table(['模拟端及楼数','H＋16 整轮','H＋32 整轮','16 三扫','16 三校','16 提交','16 楼层批写','32 快的对数'],
      comparisons.filter(v=>v.n===4000).map(p=>{
        const c=high.find(v=>v.platform===p.platform&&v.add===p.add);
        return [label(p),f(c.ms),f(p.ms32),f(c.scans),f(c.graphs),f(c.commit),f(c.floorWrite),p.wins+'/4'];
      })),
    '4,000 楼新增 5 / 128 楼时，分别有 8,005 / 8,128 次楼层及记忆的逻辑访问。两档的未命中数为 '+forKeys(tall,'copyMisses',int)+'，提交阶段实际触发模拟存储读取分别为 '+forKeys(tall.filter(c=>c.add===5),'commitReads',int)+' / '+forKeys(tall.filter(c=>c.add===128),'commitReads',int)+' 次。不能用历史楼层数估算读盘次数。下表分开列出复制、读取和校验。',
    '4,000 楼新增 128 楼时，H＋32 把每轮模拟写入从 '+forKeys(tall.filter(c=>c.add===128&&c.size===16),'writes',int)+' 次降至 '+forKeys(tall.filter(c=>c.add===128&&c.size===32),'writes',int)+' 次。共 8 对中有 '+stats128.reduce((s,p)=>s+p.wins,0)+' 对整轮更快。新增 5 楼时两档使用相同批次，测得的差异反映运行波动。单凭本轮不能判定 32 更适合日常登记。',
    '**下一步建议。** 第 ⑤ 段随历史长度增长。按四档拟合，三扫每千楼增加的耗时约为整个提交段增量的 '+span(growthRatio,v=>f(v,2))+' 倍。优先评估一次登记内三次扫描复用未变化前缀的收益，同时保留独立的提交图对照。每次都重新捕获当前消息并核对聊天身份、核心内容、选中 swipe、记忆排除、楼层锚点、清洗配置和迁移见证。图校验方向可先量化同正文摘要复用，仍逐条比对指纹、结构与引用。以上均未实施。',
    '## 口径与适用范围',
    '- [TT 稳定版 2.5.1](https://github.com/Darkatse/TauriTavern/releases/tag/v2.5.1) 为兼容基线。[存储接口](https://github.com/Darkatse/TauriTavern/blob/v2.5.1/docs/API/Extension.md#L283-L288) 按单文件发布。基于实验工作树 experiment/tt-page-peak-25、76ffcdd 及已有 H 批写改动。'+
    'Node '+conditions.node+'、Vite 8.2.2、无头 Edge '+conditions.engine+'。安卓模拟为 360×751 触屏，Win 模拟为 1280×720 桌面，二者均在同一台 Windows 上运行。未模拟手机 CPU 降速。'+
    '两端均为合成内存存储，未测 Android / Windows 原生 TT、闪存、磁盘、原生桥接、真机前台尾延迟或真实同步。[原生 ST 1.20.1](https://github.com/SillyTavern/SillyTavern/releases/tag/1.20.1) 仅覆盖单写后端模拟回归。',
    '- 每档起点是独立分支，历史每个 AI 楼层均有一条合成记忆，新增楼层各跟一条用户消息，未触发模型提取。楼层数按 AI 记录计。每次重置为相同副本，先完成 start 并确认无写入，追加一次后从 reconcile(messageSent) 计至 ready。冷启动、事后计量与冷读验图均在计时外。没有并发前台探针。',
    '- 4 档 × 2 种新增量 × 2 个模拟端 × 2 档批量 = 32 格。每格先跑 1 次无计时构建、1 次带计时预热，再交替次序实测 4 次，共 '+counts.timed+' 次正式计时。'+
    '无计时构建用来核对结果和 I/O 次数，运行次序不同，不能据此估算计时开销。表内时间统一为 ms，每项独立取中位数。总和、占比和配对差先逐轮计算，再取中位数，分项中位数相加会有偏差。每格 4 次不足以判断 P95 或发布默认值。',
    '- 计时仅由 Vite 在内存中插入，原始校验、await 顺序、提交前后快照检查、根 revision / CAS、冲突 winner 读取和提交结果 reachable 检查都保留。所有时间为墙钟耗时，包括异步等待、扫描主动让行和系统调度。不能直接解释成 CPU 时间，也不能把整段计时当作可节约的时间。');
  md('## 六阶段全矩阵',
    '① 初扫、匹配与输入指纹。② 对齐、投影、索引、状态和准备图校验。③ 写入准备记录，包括先发生的 capturing / validating、后续 sealing 到 committing。④ 提交前重扫和指纹。⑤ 从调用 commitRoot 到返回。⑥ 提交后重扫和指纹。',
    '“外校”单列第 ④ 段后、第 ⑤ 段前运行时执行的 validateCseGraph，避免并入 commitRoot 内部那次。余项包括入口、根对象构造、提交结果确认与完成记录。每行的总耗时来自完整登记。',
    table(['模拟端 · 历史 + 新增','批','整轮','① 初扫','② 准备','③ 写入','④ 前扫','外校','⑤ 提交','⑥ 后扫','余项'],
      cells.map(r=>[label(r),r.size,...[r.ms,r.initial,r.prepare,r.persist,r.before,r.preGraph,r.commit,r.after,r.other].map(v=>f(v))])),
    '## 第 ⑤ 段的内部时间',
    '开启包括读取与检查 checkpoint。装配包括并行读取和生成活动楼层视图。楼层、记忆、索引三列是装配内各自的并发时间窗，互相重叠，不能相加。内校覆盖存储层 validateCseGraph。CAS 为成功根写调用到确认，可达为 reachable 组装及标注。零散步骤如返回包验证、清理计在提交总计内。',
    table(['模拟端 · 历史 + 新增','批','提交','开启','装配','楼层窗','记忆窗','索引窗','内校','根 CAS','可达'],
      cells.map(r=>[label(r),r.size,...[r.commit,r.commitOpen,r.assembled,r.floors,r.memories,r.indexes,r.storeGraph,r.cas,r.reachable].map(v=>f(v,2))])),
    '## 增长与耗时来源',
    '表中斜率为固定新增量时，使用四档历史长度和各档中位数做带截距直线拟合得到的每千楼增量。R² 只描述这四个点的贴合度。三扫取 ①＋④＋⑥，三校取准备校验＋外校＋内校，二者互不重叠。',
    table(['模拟端','新增','批','整轮 ms/千楼','三扫 ms/千楼','三校 ms/千楼','提交 ms/千楼','提交 R²','提交 4000/500','装配 ms/千楼','内校 ms/千楼'],
      trends.map(({platform,add,size,growth:g})=>[platform,add,size,f(g.ms.per1000),f(g.scans.per1000),f(g.graphs.per1000),f(g.commit.per1000),f(g.commit.r2,3),f(g.commit.factor,2)+'×',f(g.assembled.per1000),f(g.storeGraph.per1000)])),
    'H＋16 每千楼的三扫增量为 '+span(trend.map(t=>t.growth.scans.per1000))+' ms，提交段增量为 '+span(trend.map(t=>t.growth.commit.per1000))+' ms。单看第 ⑤ 段时，内校的增长和缓存复制、索引窗需分别判断。',
    table(['模拟端 · 历史 + 新增','批','三扫','三扫占比','投影','建索引','准备校验','三校','三校占比','楼层批写','批写占比'],
      cells.map(r=>[label(r),r.size,f(r.scans),pct(r.scanPct),f(r.projection,2),f(r.indexBuild,2),f(r.preparedGraph),f(r.graphs),pct(r.graphPct),f(r.floorWrite),pct(r.floorWritePct)])));
  md('## 逻辑访问和存储调用',
    '下表给出基线。JSON 保留两个批量档的对应值。复制时间为 readConfirmed 命中后的 confirmedCopy 同步耗时，含 structuredClone 和返回对象构造。复制量按计时结束后对被克隆 data 做 JSON UTF-8 序列化估算，不能用来推算堆内存峰值。',
    '“提交读”为第 ⑤ 段调用模拟 tryGetJson 的次数，含检查点、索引、运行记录和根等键，并非每次都读楼层物理页。“整轮读”包括未命中探测。读取时间为 Map 查询及克隆的同步时间之和。索引窗还包括异步等待、解析与相关工作。',
    table(['模拟端 · 历史 + 新增','楼层命中','记忆命中','未命中','复制 MiB','复制 ms','装配读','提交读','提交读 ms','整轮读','整轮有值','整轮读 ms'],
      base.map(r=>[label(r),r.floorHits,r.memoryHits,r.copyMisses,f(r.copyB/1048576,2),f(r.copyMs),r.assemblyReads,r.commitReads,f(r.commitReadMs,3),r.reads,r.found,f(r.readMs,3)])),
    '## 正文哈希',
    '计数针对 foundation-schema.js 实际调用 SHA-256 的正文路径。每轮三次图校验各覆盖“历史＋新增”条正文，另有新增楼层写入校验。下表按 H＋16 展示。三扫 SHA 次数还包含锚点和输入快照等指纹，统计范围与正文校验分开。内容窗包含楼层结构检查、摘要请求和等待，不能当作纯哈希时间。三次源扫描的 SHA 调用数、输入字节数分别相等，三次图校验的正文输入字节数也分别相等。字节数相等本身不足以证明可复用。',
    table(['模拟端 · 历史 + 新增','三扫 SHA 次','三扫输入 B','三校正文次','三校正文 B','含写入正文次','含写入正文 B','不同正文','三校内容窗 ms'],
      base.map(r=>[label(r),int(r.scanSHA),int(r.scanBytes),int(r.graphBodyCount),int(r.graphBodyBytes),int(r.bodyCount),int(r.bodyBytes),int(r.distinctBodies),f(r.content)])),
    '## 两档配对',
    '每一对均用相同起点和新增量。配对差为每对 (32 ÷ 16 − 1) 的中位数，负值表示 32 用时更短。范围为四个配对差的最小值到最大值。新增 5 楼时均为同一批 5 条，是估计环境波动的参照。新增 128 楼时分别为 8 和 4 批。写次数包括非楼层记录。',
    '保留全部样本。4,000 楼新增 5 楼的同批次对照中，单对差异从 '+pct(Math.min(...controls.map(c=>c.pairedRange[0])))+' 到 '+pct(Math.max(...controls.map(c=>c.pairedRange[1])))+'。4,000 楼新增 128 楼的配对中位差分别为 '+stats128.map(c=>c.platform+' '+f(c.pairedPct,2)+'%').join('、')+'。用两个整轮中位数直接相除，结果可能与先配对再取中位数的符号不同。',
    table(['模拟端 · 历史 + 新增','16 整轮','32 整轮','配对差','配对范围','32 快的对数','16/32 写次数','16/32 楼层写 ms','16/32 写入 KiB'],
      comparisons.map(p=>{
        const [a,b]=cells.filter(r=>r.n===p.n&&r.add===p.add&&r.platform===p.platform);
        return [label(p),f(p.ms16),f(p.ms32),pct(p.pairedPct),p.pairedRange.map(pct).join(' 至 '),p.wins+'/4',a.writes+' / '+b.writes,f(a.floorWrite)+' / '+f(b.floorWrite),f(a.writeBytes/1024)+' / '+f(b.writeBytes/1024)];
      })));
  md('## 校验与复现',
    '- '+counts.all+' 次登记均通过。高楼层含 '+counts.plain+' 次无计时、'+counts.warm+' 次预热及 '+counts.timed+' 次计时，另有 '+counts.qa+' 次共用测试档对照。每次都检查批次、成功根 CAS 一次且 revision 加一、completed、历史记忆数和冷读无写入。同起点和新增量的完整可达图 SHA-256 在两种构建、两端和两档之间一致。同一批量下读写次数一致，动态时间戳和 generationId 参与压缩，写入字节单独记录。',
    '- TT-QA v1 共 '+qa.files+' 个文件摘要通过。24 / 360 条消息档分别有 12 / 180 个 AI 楼层。CHAT-01（#12 思维链、#18 swipe 保存）、CHAT-04（长档顺序数据）、STORE-01（分支身份与冷读）、PERF-01（连续追加部分）为合成回归。未覆盖 UI、流式渲染、真实同步与断电。既有离线安全回归 '+safety.pass+' 项通过，含 STORE-02 离线双副本、ST 单写回退、异常批次、恢复和冲突保护。',
    '- 运行位置为 '+code('experiments/tt-cow')+'。预先设置 TT_FIXTURE_ROOT、PLAYWRIGHT_ENTRY、CHROMIUM_PATH。令 $d 指向新的隔离数据目录，$out 指向新的报告目录。原始合成副本、逐次日志和安全回归保存在本机相邻的 '+code('Knots-refs/r10-76ffcdd')+'。相同原始副本可用于复测，重新生成时动态元数据可能不同。',
    String.fromCharCode(96).repeat(3)+'powershell\n'+[
      'node --max-old-space-size=4096 inputs10.mjs "$d"',
      'node browser10.mjs "$d" "$d/qab.jsonl" qa',
      'node browser10.mjs "$d" "$d/matrixb.jsonl" full',
      '$env:QQJ_TEST_PACKED = "1"','$env:QQJ_LAB_MODE = "runsHot"',
      'node --test --test-concurrency=1 --test-reporter=spec round8.test.mjs round7.test.mjs round6.test.mjs round5.test.mjs *> "$d/safety.log"',
      'node summarize10.mjs "$d" "$out" qab.jsonl matrixb.jsonl',
      'node verify10.mjs "$out"'
    ].join('\n')+'\n'+String.fromCharCode(96).repeat(3));
  return sections.join('\n\n')+'\n';
}
