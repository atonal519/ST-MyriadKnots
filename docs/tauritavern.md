# TauriTavern native storage adapter

## 同步设备升级

首次写入前，先备份聊天和记忆、暂停同步，把所有设备的千千结统一升级到支持 `w-` 合并页的版本。缓存 492 及更早的主库版本只识别散文件。请避免新旧端混写，勿在多台设备上并行整理或离线改同一档。跨宿主迁移或未同步扩展存储时，分别导出聊天与记忆包并手动导入。整理后请保留备份，旧版不能直接打开合并页。

## Windows 和 Android 单聊天加速

在 TT 原生存储中选择目标聊天。设备保留本地偏好，支持读写的扩展存储另存所选聊天与继承分支的 UUID（`qqj-tt-preferences-v1`）。同步范围覆盖这个命名空间时，另一台设备可读取同一选择。关闭或切换目标后，后续操作按新选择执行。

批读按物理键排列，在同一张表、同一组至多 8 个请求持锁期间复用合并页，按原请求顺序返回。导出使用原生批量枚举，保留末次修订核对。预览按需暂存最多 64 个 256 KiB 文件块，预览完成后释放，导入前重新从原文件核验。仅在所选表整理时并发预读至多 4 个散文件。合并后仍读回核验，删除散文件前逐一重新核对。自动去重与永久删除不使用加速路径。

TauriTavern 2.2.0 exposes `extension.store` but does not run the ST-BaiNiaoData Node server plugin. This adapter implements the BaiNiao record transport on that native store. Ordinary SillyTavern/Luker and explicitly injected transports retain their HTTP behavior; global fetch and model requests are not replaced.

The API contract was checked against [TauriTavern v2.2.0 extension.store](https://github.com/Darkatse/TauriTavern/blob/v2.2.0/docs/API/Extension.md) and the compatible [v2.4.0 API](https://github.com/Darkatse/TauriTavern/blob/v2.4.0/docs/API/Extension.md). The Windows 2.4.0 JSON bridge was also checked against its [implementation](https://github.com/Darkatse/TauriTavern/blob/v2.4.0/src/tauri/main/api/extension-store.js): it transfers bytes in chunks but still serializes each complete JSON value. The manifest includes the original author's name because the TT installer requires an author field.

## TT 2.5.1 · 同步清单与存储维护

[TT 的 LAN Sync 与远端 TT-Sync](https://github.com/Darkatse/TauriTavern/blob/v2.5.1/docs/CurrentState/Sync.md)共用 v2 计划和传输机制。[2.6.0 的计划路由](https://github.com/Darkatse/TT-Sync/blob/v2.6.0/crates/ttsync-http/src/server.rs)对推送和拉取的计划请求都设置了 32 MiB 限制。大批小文件会让清单本身超限。

- 估算按[扩展存储相对路径](https://github.com/Darkatse/TauriTavern/blob/v2.5.1/docs/API/Extension.md)和[清单条目](https://github.com/Darkatse/TT-Sync/blob/v2.6.0/crates/ttsync-contract/src/manifest.rs)计算，包含路径、JSON 字节数的位数、13 位修改时间和分隔符。到期索引按典型大小估算。没有计入可选内容哈希、计划外层、其他命名空间或其他数据集。插件未修改 TT 服务器限制。
- studio.11 在确认记录不存在后，将符合条件的新增小记录写入本聊天表的 `w-` 页，按键哈希每两位二进制前缀分组。新回收站到期索引在单独的表中合并。每页追加上限为 48 条、192 KiB，放不下的记录进入下一级，满页不拆分，超过 12 层退回独立文件。根记录、工作区、部分活动索引、大记录和旧格式记录继续单独保存。
- 自动写入不会把已有散文件或 studio.10 的 `p-` 页搬入新页。已有记录按原位置更新，正常聊天仍会发布根记录和更新版本。仅手动选择「整理同步文件」才会把旧散文件合并到 `p-` 页。首次写入前应备份、暂停同步并将全部 TT 设备升级到 studio.11 或更高兼容版本。避免双端独立写入同一页后再同步，旧版无法读取 `w-` 页。
- 保留每条记录的原始序列化文本、修订号、生成身份及删除历史。写完逐行读回比对，再逐个复核散文件并移除。中断可能留下两份内容相同的记录，重试可以归并。两份内容不同时停止并检查备份，别强行覆盖。顺序枚举按物理文件分批读取，批写同一页时串行更新。
- 身份核对使用角色的完整文件名列表、群聊目录和 [TT ChatHandle 元数据接口](https://github.com/Darkatse/TauriTavern/blob/v2.5.1/docs/API/Chat.md)。若当前聊天无法在磁盘上互证、元数据读取失败、身份损坏或检测到冲突，则禁止删除。现存 UUID、同名绑定、已识别的分支源、迁移源、撤销依赖、未就绪存档保留。勾选项仅在本次预览有效，确认后重新核验目录、内容指纹和选中项，并在移除每个文件前复查。不会删除聊天文件或整张共享表。
- 清理依据仅限本机可枚举的目录，无法证明其他设备、外部文件和备份不再需要这些记忆。TT 没有向扩展提供跨进程事务。避免同时同步、改名、导入或用别的实例修改存档。删除不能回滚，停止后需要再次核对。旧版和新版本混用、两端各自独立整理再无删除地叠加同步都可能留下冲突副本。
- 入口只在默认 TT 原生存储中启用。普通 SillyTavern、Luker 与自定义 HTTP 接口沿用原流程。

### 同步后重复散文件检查（studio.12）

TT 2.5.1 的[扩展接口](https://github.com/Darkatse/TauriTavern/blob/v2.5.1/docs/API/README.md)没有公开同步结束通知。插件启用时，在启动、回到前台或打开存储管理后延迟检查。相邻触发会合并，检查遇到生成、推敲改写、其他维护或退后台会暂停。长时间繁忙后可在同步完成后重新加载。studio.13 起，首页也可整理和查看占用，不会创建聊天身份或授权删除。离开首页后停止后续操作。仅在已就绪的单人聊天内重新核对身份后允许选择性永久删除。

检查只遍历千千结的记录表和到期索引。按键前缀查找可能含有同一记录的合并文件。聊天记录须有就绪的根记录，表与聊天、逻辑键与记录 ID 必须相符。逐项核对完整序列化内容，包括版本与回收记录，在插件写锁内重新读取两份后只移除多余散文件。遇到多页命中、内容不同、读取异常或身份不明时保留疑点文件。该功能不会清理废弃聊天，也不合并独有散文件。TT 不提供跨文件原子比较删除，检查期间请避免其他实例写入或反向同步。

### 本地验证记录

模拟从旧版升级时，打开已有 24 楼的存档，未写入任何文件。手动编辑一条摘要后，原文件中仅 `v3-root` 改变。重新打开可见新摘要，旧楼层和人物状态内容保持一致，人物状态的新版本指向原版本。此结果仅覆盖该编辑场景，正常聊天、回收和手动整理仍可能更新其他记录。

studio.11 自动写入测试中，4,608 条小记录和一份根记录共生成 273 个文件，未运行手动整理。混合旧档测试在散文件、手动合并页和回收站记录基础上新增 1,025 条，原文件内容逐字节一致。单独的磁盘测试追加 40 条独立记录后冷启动，旧记忆图读取结果一致。这些追加测试没有编辑旧记忆或发布新的聊天根记录。

使用 Node 24、Vite 8.2.2 与合成 TT 存储夹具。单聊天 4,609 个小文件整理后保留 257 个文件，清单估算由 1,115,379 降至 46,789 字节。另一组 1,027 个文件降至 252 个，顺序列举每个物理文件读取一次。验证了重启、冲突、中断、未到期恢复、到期回收、身份复核、误选和重复提交保护。无头 Edge 以 360 px 触屏和 1280 px 键盘环境检查界面。未在 Android 或 Windows TT 真机上写入数据或实测同步，结果不能预测特定存档的清单大小。

## Storage and compatibility

- Namespace: `qqj-bainiao-v1`; tables and record keys are hashes, not user-supplied paths.
- One logical slot holds a record envelope and its deletion history. Slots may be loose or grouped in a page. Get, put, list, delete, restore and permanent removal follow the backend client's expected responses and revision checks.
- JSON is serialized inside a versioned wrapper before crossing the native boundary. Rust JSON key sorting must not change JavaScript fingerprints. Older object-format records remain readable; legacy index field order is repaired only if the original fingerprint matches exactly.
- The namespace and format preserve records from the existing TT adaptation. Synthetic migration fixtures contain fictional data, not exported user chats.
- Concurrent clients share a write queue and use Web Locks where available. The public store API provides no native compare-and-swap across independent app processes or external writers.
- Cancellation prevents queued writes; a write already handed to native code can finish after cancellation. Re-read its revision before retrying.
- Record batches contain up to 64 IDs and read at most eight native files concurrently. The batch holds the shared queue until all submitted reads finish, including after cancellation, so writes remain isolated from reads.
- TT can use the existing IndexedDB core-record cache. Each load checks the native root before reusing records for that exact root version; edits, imports and undo retain their version checks. The cache switch is available under Settings → Memory settings and takes effect after a page reload. Disabling or unavailable IndexedDB reads from native storage instead.
- Automatic large exports write a single `.qqj-memory` file through the browser file API, or through an OPFS temporary file and TT 2.4's public `download()` helper. The file contains the existing volume checksums and final manifest; imports read it by ranges. Environments without those file capabilities automatically submit the existing separate volumes and manifest to the host downloader. Browser download permissions still apply.
- Import undo records store only QQJ-owned metadata and candidate-reply witnesses. Full chat bodies and other plugins' variables stay in the chat file, avoiding a second giant native JSON write at import completion. Existing full-chat undo records remain readable. The request deadline is unchanged; diagnostics label this write `memoryTransferRollback`.
- Native reads return the freshly parsed JSON directly, avoiding a second serialize/parse copy. The storage format, key order, revision checks, read/write locking and lazy iteration are unchanged.
- Automatic trash collection checkpoints each acknowledged page in a separate native extension namespace. An active page retains the data lock until it settles. New pages yield to chat preparation, memory inspection, and commits. Each record is read and checked under the same data lock before removing its expired trash versions.
- The TT adapter caches table and key names for consecutive pages of one sweep. Resuming after restart enumerates again from the saved cursor. The 4,609-record adapter test compares the number of native calls with and without the cache.

## Validation and limits

The test transport persists to temporary files and recursively sorts object keys to simulate the native JSON boundary. Tests cover bounded batch reads, cold and cached reads, manual edits, import and undo, foundation initialization, legacy failed-run recovery, corrupted data, revision conflicts, deletion history, cancellation and restart. A production bundle test confirms that TT uses the native store without BaiNiao HTTP requests.

The large-chat regression uses 93,170,834 bytes of synthetic chat data and verifies import, undo and preservation of unrelated variables and replies. It exercises the compact undo write rather than extending the timeout. Native-boundary isolation tests cover put/get, duplicate batch IDs, list, iteration and trash restoration. These tests do not establish Windows TT device throughput or successful import of a user's archive.

iOS device, real model API and existing user-archive end-to-end validation are still pending. This adapter does not migrate a SillyTavern server's data directory and does not add cross-device synchronization.
