const f=(v,d=1)=>v==null?'—':v.toFixed(d);
const range=(a,d=1)=>[...new Set([Math.min(...a),Math.max(...a)].map(v=>f(v,d)))].join(' 至 ');
const sum=a=>a.reduce((x,y)=>x+y,0);
const table=(keys,rows)=>['| '+keys.join(' | ')+' |','|---|'+keys.slice(1).map(()=>'---:|').join(''),
  ...rows.map(r=>'| '+r.join(' | ')+' |')].join('\n');
const label=c=>c.platform+' · '+c.n+' + '+c.add;
const arrow=(c,k,d=1)=>f(c.original[k],d)+' → '+f(c.prefix[k],d);
const slug='https://github.com/atonal519/ST-MyriadKnots/issues/21#issuecomment-';
const code=s=>String.fromCharCode(96)+s+String.fromCharCode(96);
export function report11(data){
  const {cases,counts,env}=data;
  const rows=data.cells.filter(r=>r.n>=500);
  const core=rows.filter(r=>r.size===16);
  const high=core.filter(r=>r.n===4000),large=high.filter(r=>r.add===128);
  const stage=['# 第十一轮 · 登记内扫描前缀复用',
    '2026-12-25　[作者本轮建议]('+slug+'8043736305) · [第十轮反馈]('+slug+'8042309086) · [定位报告](ROUND10.md) · [逐组数据](measurements-round11.json)',
    '本次只在实验构建试用前缀复用，保留单楼原路和 H＋16 / H＋32 两档，未修改插件源码、实际默认设置、TT 宿主、三次图校验或提交路径。未做操作内跨图正文哈希复用，也未共享确认缓存中的记录。',
    '## 主要发现',
    '4,000 楼、H＋16，四种组合共 16 对，复用后有 **'+sum(high.map(x=>x.faster))+' 对整轮更快**。三次候选扫描合计的配对降幅中位数为 **'+range(high.map(c=>c.scanChange))+'%**，整轮为 **'+range(high.map(c=>c.change))+'%**。正数表示缩短，负数表示变慢。每组仅 4 对，全部保留，不据此判断尾延迟或真机表现。',
    table(['模拟端 · 历史 + 新增','原整轮','复用整轮','配对降幅','配对节省 ms','三扫合计','更快对数'],
      core.map(c=>[label(c),f(c.original.ms),f(c.prefix.ms),f(c.change)+'%',f(c.difference),arrow(c,'scan'),c.faster+'/4'])),
    '4,000 楼新增 128 楼时，首扫仍完整计算 4,128 个候选，前后重扫各命中 4,128 个。候选扫描期间的 SHA-256 调用数（三次合计）从 '+large[0].original.hashes+' 降至 '+large[0].prefix.hashes+'。重扫各保留一次清洗配置摘要。这里没有计入独立的输入快照摘要和提交图校验，也不能从调用次数直接推算墙钟收益。',
    '重扫循环的最长片段缩短，但整轮最长的浏览器长任务没有稳定缩短。全程仍逐条核对候选并按原有节奏主动让行。不能从本轮推断前台尾延迟、设备发热或存储峰值改善。下一步可另测只在准备和提交前复用同操作中逐字相同的规范正文摘要。存储层仍需独立重算，确认缓存的深复制暂时保留。',
    '## 如何看表',
    '- Android 360×751 触屏与 Windows 1280×720 桌面均为同机隔离 Edge '+env[0].engine+' 模拟，使用内存模拟存储，不含真实 TT 进程、移动 CPU、闪存或网络。每次恢复第十轮完全相同的合成副本，启动后只追加一次，登记从 reconcile 到 ready，计时后再用独立设备冷读。每轮只跑一个登记，不叠加前台请求。',
    '- 每个历史档先在两个模拟端各预热一对 H＋16 新增 128 楼。正式测试在固定端、历史、增量与批量下，交替跑原扫描与前缀复用。四对中原扫描先跑两对，前缀复用先跑两对。共 '+counts.timed+' 次正式计时、'+counts.warm+' 次预热、'+counts.qa+' 次 24 / 360 条消息共用测试档对照。另做不同消息变化与异常场景。',
    '- 所有时长单位为 ms。箭头为原扫描 → 复用，两边分别取中位数。每对的节省为原值减复用值，降幅为节省除以原值，再取四对中位数。三扫合计先按轮相加。扫描从进入候选扫描函数到返回，含本轮见证核查和额外绑定检查，不包含独立的输入指纹、常规绑定和稳定边界计算，因此不与第十轮宽口径阶段直接相减。',
    '## 全部组合的扫描时长',
    table(['模拟端 · 历史 + 新增','批','首扫','提交前扫','提交后扫','三扫合计','三扫降幅','整轮','整轮降幅','更快对数'],
      rows.map(c=>[label(c),c.size,arrow(c,'first'),arrow(c,'before'),arrow(c,'after'),arrow(c,'scan'),f(c.scanChange)+'%',arrow(c,'ms'),f(c.change)+'%',c.faster+'/4'])),
    '## 最长片段与浏览器长任务',
    '每栏取四次实测中最大值。扫描片段沿用已有 maximumChunkMs，按每 50 个候选之间的墙钟时间计，含摘要等待，不含主动让行的等待、扫描外的前后检查及绑定。整轮长任务来自浏览器 PerformanceObserver，覆盖登记窗口内开始且被浏览器报告的主线程长任务，可能跨越阶段边界。横线表示无达到报告门槛的任务。两者都不是纯 CPU 时间。',
    table(['模拟端 · 历史 + 新增','批','三次扫描最长片段','两次重扫最长片段','整轮最长可见长任务','三扫 SHA 次数','重扫合计命中'],
      rows.map(c=>[label(c),c.size,arrow(c,'peak',2),arrow(c,'rescanPeak',2),arrow(c,'longest',0),arrow(c,'hashes',0),c.prefix.hits])),
    '## 复用范围和失效点',
    '- 在实验构建中利用原扫描器现有的候选读取和保存位置。只在同一个 TT 登记操作内保留一代有界前缀，最多 8,192 个候选和约 4 Mi 个 UTF-16 码元的文本预算，二者任一到限即停止保存后续候选。通过弱键关联，操作结束主动释放。不保留宿主消息数组、楼层绑定、稳定楼数、快照或校验结果。',
    '- 每次重新读取当前宿主消息并核对聊天、人物、叙事代次、清洗配置及格式指纹。逐条核对位置、选中内容与 swipe、正文、排除、楼标及下一用户见证。遇到首个变化即停止命中，之后的候选全部走原扫描。改动用户正文且见证不变时，只允许复用 foundation 候选，后续记忆来源校验保持原路。',
    '- 每次仍分区、匹配、重算稳定边界及输入快照。发生绑定问题、前缀无法逐楼对齐、稳定性变化或跳过空候选时保守全扫。当前实验对存在迁移描述、别名或 Studio 反馈边界的聊天直接全扫，覆盖面比仅在见证发生改变时失效更窄。未知清洗配置及原生 ST 保留原扫描。',
    '- 提交前后读取当前消息、根 revision / CAS、冲突后 winner 读取、可达图核对均沿用原逻辑。正文摘要复用和内部只读视图留待单独评审。第九轮的独立备份与恢复工具和原始回放数据未变，未新增迁移或清理，未解决同步共存超限。',
    '## 变化及回退验证',
    '下表使用 8 个 AI 候选的合成消息序列逐项修改，另有测试档和上限用例。重算起点按本次候选编号从 1 开始，横线表示当前候选均已复用。每项均与全扫逐字段比较，并核对输入指纹和内容异常。',
    table(['变化','命中','重算起点','原因'],cases.scanner.map(r=>[r.name,r.hits,r.start??'—',r.reason])),
    '另有 '+cases.stress.length+' 次有固定种子的连续混合变更。以下 '+cases.operations.length+' 对从共用档进入真实插件登记路径，分别在 committing 进度保存后、根写入确认后改动合成聊天。原路径和复用路径分别核对状态、根修订、checkpoint、root、冷读 reachable。对于本应阻止提交的情况，按与原路径一致的 stale / 复查或后续恢复行为判定。',
    table(['模拟端','触发点','事件','第一次返回 → 最终','根写数','各次命中 / 原因'],
      cases.operations.map(c=>[c.platform,c.phase,c.name,c.summary.status+' → '+c.summary.settled,c.summary.roots,c.scans.map(s=>s.hits+'/'+s.reason).join('，')])),
    '## 安全回归与边界',
    '- 变化测试中，提交前强制排除已有摘要的旧楼，两条路径都先返回 stale，后续登记触发旧有保护并进入 error，根写入为零，冷读全图与起点一致。排除尚无摘要的新增楼时，两条路径均重新登记成功，核对了检查点中的排除标记。重复楼标在两条路径均进入 needsReview。中途切换聊天不能把旧操作的结果写到新聊天。',
    '- 初次 Studio 待处理状态测试发现，连续触发回退时后续原因会覆盖第一次触发原因。仅修正原因记录后，复测了定向变化、混合变化、登记过程变更、存储与相邻回归。'+(data.diagnostic?'另复测两端共用档 '+data.diagnostic.confirmation+' 次。性能矩阵沿用诊断记录修正前的构建，已重建核对其摘要，所有正式计时均未触发回退。':''),
    '- '+counts.all+' 次普通登记均核对根 CAS、楼层和记忆数量、批次、冷读无写入。每个起点和新增量对应的根、检查点和冷读可达图摘要逐项一致，完整图也与第十轮相同。相同批量下两条路径的模拟读写次数一致。另有 '+data.safety.pass+' 项存储安全回归、'+data.adjacent.pass+' 项基础层、迁移、分支和导入导出回归通过。',
    '- [TT 正式版 2.5.1](https://github.com/Darkatse/TauriTavern/releases/tag/v2.5.1) 为兼容基线，涉及扩展来源确认和 Agent 并发记录修复。[扩展存储契约](https://github.com/Darkatse/TauriTavern/blob/v2.5.1/docs/API/Extension.md#L283-L288) 没有跨键事务保证。[原生 ST 1.20.1](https://github.com/SillyTavern/SillyTavern/releases/tag/1.20.1) 仅验证无 TT 能力的扫描回退及原生风格模拟后端。TT-QA v1 的 11 项文件摘要已核对，覆盖 CHAT-01、CHAT-04 数据层、STORE-01、STORE-02 和 PERF-01 追加部分。两端真机、真实同步、原生 ST 实例和 UI 未测。',
    '## 复现',
    '在 experiment/tt-page-peak-25 的 experiments/tt-cow 中运行，基础提交 76ffcdd，保留第十轮的输入与已有实验改动。使用相同 Node 24、Vite、Playwright 与本机 Edge 路径，$old 为原合成副本目录，$d 为新隔离输出目录。'+
      '命令中的 TT_FIXTURE_ROOT、CHROMIUM_PATH 和 PLAYWRIGHT_ENTRY 沿用第十轮设置。',
    String.fromCharCode(96).repeat(3)+'powershell\n'+[
      'node browser11.mjs "$old" "$d/qa2.jsonl" qa',
      'node browser11.mjs "$old" "$d/full.jsonl" full',
      '$env:LAB11_COMPARE="1"',
      'node --import ./loader11.mjs cases11.mjs "$old" "$d/cases.json"',
      '$env:LAB11_COMPARE="0"','$env:QQJ_TEST_PACKED="1"','$env:QQJ_LAB_MODE="runsHot"',
      'node --import ./loader11.mjs --test --test-concurrency=1 --test-reporter=spec round8.test.mjs round7.test.mjs round6.test.mjs round5.test.mjs *> "$d/safety.log"',
      '$env:QQJ_TEST_PACKED=$null','$env:QQJ_LAB_MODE=$null',
      'node --import ./loader11.mjs --test --test-concurrency=1 --test-reporter=spec ../../tests/v3-foundation.test.mjs ../../tests/chat-memory-migration.test.mjs ../../tests/v3-chat-fork.test.mjs ../../tests/memory-transfer-graph.test.mjs ../../tests/memory-transfer.test.mjs *> "$d/adjacent.log"',
      'node summarize11.mjs "$d" "$d" cases.json safety.log adjacent.log'
    ].join('\n')+'\n'+String.fromCharCode(96).repeat(3)];
  return stage.join('\n\n')+'\n';
}
