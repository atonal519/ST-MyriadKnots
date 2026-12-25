# TT 2.5.1 同步覆盖前能做什么

核查日期为 2026-12-23。对照 [官方稳定发布](https://github.com/Darkatse/TauriTavern/releases/tag/v2.5.1)，本机进程版本为 2.5.1。核对了官方标签对应的提交 9e19cdfae3044ec95ca99b84e220abb5d3ca37d7，以及 TT-Sync 2.6.0 的客户端和计划代码。以下为源码核查，不涉及用户设备的实际同步。

## 结论

**TT 内部先生成文件计划，现有公开扩展接口没有提供覆盖前暂停、检查两端记忆、等待备份完成并批准执行的回调。** 不能把监听进度事件当成可靠的同步拦截。即使给千千结新增手动核对按钮，自动上传和对端发起的回拉仍可能绕过该按钮。

| 核查点 | 观察到的行为与限制 |
| --- | --- |
| 扩展接口 | [公开 API 目录](https://github.com/Darkatse/TauriTavern/blob/v2.5.1/docs/API/README.md)及[扩展存储契约](https://github.com/Darkatse/TauriTavern/blob/v2.5.1/docs/API/Extension.md)提供本机数据操作。没有看到供插件预览对端计划、暂停作业或否决覆盖的契约。 |
| 手动镜像提示 | [镜像切换确认](https://github.com/Darkatse/TauriTavern/blob/v2.5.1/src/scripts/tauri/setting/setting-panel/sync-popup.js#L354-L410)提示目标独有文件可能被删除，允许选择始终镜像。未见逐聊天冲突审阅和备份确认。 |
| 计划形成 | [文件选择逻辑](https://docs.rs/crate/ttsync-core/2.6.0/source/src/plan.rs)按路径、大小和修改时间选择。Exact 以源端为准。PreferNewer 对同路径、目标时间严格较新的文件有保护，依赖设备时钟。大小与时间都相同可能跳过不同内容。两者均不合并 V3 记忆。 |
| 计划执行 | [客户端引擎](https://docs.rs/crate/ttsync-client/2.6.0/source/src/engine.rs)的拉取路径在 validate_plan_scope 和 set_plan 之后进入 apply_pull_plan。TT 侧 [set_plan](https://github.com/Darkatse/TauriTavern/blob/v2.5.1/src-tauri/crates/tt-adapter-sync/src/sync/workspace.rs#L62-L91)转交数据库传输组件，没有调用扩展确认。推送也由引擎执行计划。 |
| 宿主事件 | [事件类型](https://github.com/Darkatse/TauriTavern/blob/v2.5.1/src-tauri/crates/tt-contracts/src/sync.rs#L244-L260)只有进度、完成、远端已接受和失败。[进度观察器](https://github.com/Darkatse/TauriTavern/blob/v2.5.1/src-tauri/crates/tt-adapter-sync/src/sync/observer.rs#L19-L34)发通知，无等待批准的返回值。[待确认请求](https://github.com/Darkatse/TauriTavern/blob/v2.5.1/src-tauri/crates/tauritavern/src/infrastructure/sync_host.rs#L114-L149)用于配对。 |
| 远端与自动任务 | [LAN 接收端](https://github.com/Darkatse/TauriTavern/blob/v2.5.1/src-tauri/crates/tt-application/src/services/lan_sync_service/inbound.rs#L136-L168)校验选项、申请作业并后台启动。[自动作业](https://github.com/Darkatse/TauriTavern/blob/v2.5.1/src-tauri/crates/tt-application/src/services/sync_automation_service.rs#L340-L355)直接走协调器。[互斥门禁](https://github.com/Darkatse/TauriTavern/blob/v2.5.1/src-tauri/crates/tt-application/src/services/sync_job_coordinator.rs#L42-L90)限制同时执行的任务，不能为插件提供双端一致快照。 |
| 失败语义 | [同步文档](https://github.com/Darkatse/TauriTavern/blob/v2.5.1/docs/CurrentState/Sync.md)说明单文件原子发布，部分失败保留已完成文件。多文件记忆图可能需要重试和冷读复核。 |

## 备份范围

[全局扩展存储](https://github.com/Darkatse/TauriTavern/blob/v2.5.1/docs/API/Extension.md#L1-L7)在数据根目录下的 `_tauritavern/extension-store/`。[完整数据归档与单用户备份](https://github.com/Darkatse/TauriTavern/blob/v2.5.1/src-tauri/crates/tt-adapter-archive/src/data_archive/export.rs#L23-L57)分别从 data_root 和 user_root 开始。完整归档按代码范围包含全局扩展文件，单用户备份不覆盖该目录。两种操作也有[独立的宿主命令](https://github.com/Darkatse/TauriTavern/blob/v2.5.1/src-tauri/crates/tauritavern/src/presentation/commands/data_archive_commands.rs#L118-L166)。未发现同步前自动为千千结制作完整归档并核验成功的步骤。

在宿主没有新增接口前，可先暂停双端自动同步并避免相互发起同步，在双端各自完成完整数据归档，保存在同步范围外。核实归档内有聊天文件和全局扩展存储。重要聊天再从千千结单独导出，保留两份修订。完整归档可能包含敏感内容，应妥善保管。此流程依赖使用者协调，不保证能阻止并发覆盖。

## 希望 TT 宿主提供的能力

在接收端首次写入或删除前，对手动、自动和对端发起的任务统一提供可等待的计划审阅接口。开放计划涉及的路径、操作类型、可验证的版本标识和本地一致快照。插件可选择继续、取消或先导出备份。批准后若源端或目标端版本发生变化，须重新生成计划。若无法提供双端内容，至少允许接收端在落盘前完成本地备份，失败时中止。
