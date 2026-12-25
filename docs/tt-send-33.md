# TT 双端长聊天试用 .33

适用分支为 `tt-trial-26`，上一版为 [.32](tt-send-32.md)。宿主参照 [TT v2.5.1](https://github.com/Darkatse/TauriTavern/releases/tag/v2.5.1) 和 [SillyTavern 1.20.1](https://github.com/SillyTavern/SillyTavern/releases/tag/1.20.1)。本轮处理 [#18 的开档建议](https://github.com/atonal519/ST-MyriadKnots/issues/18#issuecomment-8054532039)。

## 试用时看哪里

1. 从该分支更新，重载后确认版本为 `1.3.10-tt-studio.33`。保留原缓存和索引。使用相同设备、设置与测试长档，先从最近聊天进入，再切到另一档后切回。每次等向量任务结束，分别从记忆管理的详细诊断中复制「加载与存储计时」。记录中途是否发生后台重载。
2. 每份看 `timing.open.display`。同一聊天稳定打开时预期 `commits=1`。达到 512 楼的 TT 长档每批最多处理 128 楼。若仍有 4,617 楼且没有中途重试，应见 `slicedFloors=4617`、`slices=37`、`syncFloors=0`。留意读取资料时能否滚动、完整楼层和人物是否一起出现、向量提示持续多久。
3. 首次发送另测。仅在隔离测试档使用模拟回复，检查是否等显示完成、能否正常结束、是否发生重复召回。在初始两份计时之间不新增消息。请勿分享正文、密钥或完整诊断。

## 如何判断计时

- `source` 标出聊天切换或直接启动。`owner` 是本页的打开序号。通知可以多次到达，`attempts` 统计加载尝试，`retries` 统计候选失效后重新加载，`commits` 统计完整状态发布。重试时已处理楼数可能含废弃批次。若最终通知触发切档或修改，原结果不能放行发送。
- `firstReadyMs`、`notifyCheckMs`、`releaseCheckMs` 是完整显示、首次通知复核和完成通知复核的相对时刻。与 `open.firstPrepareReadyMs` 及有发送时的 `open.send` 对照。计时取整后可落在同一毫秒。
- `send.http` 仅关联拦截器结束后浏览器可见的唯一同源正文资源候选，`fetchStartMs`、`requestStartMs` 按宿主可见程度记录。多条为 `ambiguous`，缺失或中止为 `unobserved`。无法据此证明宿主内部创建对象、物理发包或服务端收包时刻。插件没有替换宿主网络接口。
- `open.stages.foundationMs` 包含扫描、读根、检查点、运行记录、缓存与图校验。重点看 `candidateScanMs`、`scanYieldMs`、`idbBatchMs`、`cacheDigestBatchMs`、`cacheCheckBatchMs`、`graphYieldMs`。并行校验按批次测经过时间。结果提取、单项校验、复制等子项与父项有重叠，不能直接相加。未走的阶段可能没有字段。
- `open.vectorScan` 记录后台排队去重前整理快照的工作。`open.vector` 对应本次打开关联的最近一次向量增量任务。看 `status`、`unchangedBy`、`chunks`、`characters`、`witnessBatches`、`newChunks`、`reusedChunks` 和 `stages`。来源读根与整理、分块、模型配置、签名、分片见证和编号、旧向量载入与比较分别记录。没有安全的全正文见证时仍逐项核对。
- `manifestReads` 和 `shardReads` 是逻辑条数，`clientReads` 是索引客户端读调用，`storageReadCalls` 和 `storageWriteCalls` 是索引存储请求经过批量或逐条回退后交给后端适配器的次数。来源图、向量生成另计。上述数值均不能直接换算为磁盘读写次数。`overlapMs` 记录与开档时间的重叠，向量总耗时不可直接叠加到 `open.totalMs`。
- `maxFrameGapMs` 与 `maxHeartbeatGapMs` 分别反映前台动画帧和心跳间隔。浏览器或宿主不提供相应能力时可能缺项。

## 隔离验证

- Node.js 24 的合成事件用例覆盖基础图先到、后到、重复通知、修订和检查点变化、切档、手动刷新、发送追加及读失败。无中途修改的 513 楼事件复现，.32 两次加载、实际分批 0 楼，.33 一次加载、5 批、一次完整提交。向量 17 条全部不变时仍核对两批，原地改一条后只重新生成一条。
- Edge 159 无头环境模拟 Windows TT 和 Android TT，使用真实浏览器 IndexedDB、模拟宿主表及离线返回。另覆盖原生 ST 兼容路径。24、360 和扩展到 4,612 楼的合成数据共 36 组，含基线对照。4 组 TT 长档在同步后打开、缓存命中重进时均单次提交、37 批。测试代码在等待放行后创建空请求，浏览器本地拦截成功，未访问模型或真实同步服务。
- 共用测试档 v1 对应 CHAT-01、CHAT-04、GEN-02、GEN-03、STORE-01、STORE-02、PERF-01 中与本次改动相关的路径。覆盖失效拦截、滚动与清理、来源变更、模拟缓存复用和选材一致性。尚待 Android WebView、Windows TT 和原生 ST 实机验证，尤其是宿主真实请求时序、后台重载、体感与发热。
