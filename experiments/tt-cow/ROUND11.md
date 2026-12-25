# 第十一轮 · 登记内扫描前缀复用

2026-12-25　[作者本轮建议](https://github.com/atonal519/ST-MyriadKnots/issues/21#issuecomment-8043736305) · [第十轮反馈](https://github.com/atonal519/ST-MyriadKnots/issues/21#issuecomment-8042309086) · [定位报告](ROUND10.md) · [逐组数据](measurements-round11.json)

本次只在实验构建试用前缀复用，保留单楼原路和 H＋16 / H＋32 两档，未修改插件源码、实际默认设置、TT 宿主、三次图校验或提交路径。未做操作内跨图正文哈希复用，也未共享确认缓存中的记录。

## 主要发现

4,000 楼、H＋16，四种组合共 16 对，复用后有 **16 对整轮更快**。三次候选扫描合计的配对降幅中位数为 **11.6 至 13.2%**，整轮为 **3.8 至 8.9%**。正数表示缩短，负数表示变慢。每组仅 4 对，全部保留，不据此判断尾延迟或真机表现。

| 模拟端 · 历史 + 新增 | 原整轮 | 复用整轮 | 配对降幅 | 配对节省 ms | 三扫合计 | 更快对数 |
|---|---:|---:|---:|---:|---:|---:|
| Android · 500 + 5 | 327.7 | 301.1 | 8.1% | 26.5 | 129.7 → 108.3 | 3/4 |
| Windows · 500 + 5 | 331.3 | 297.3 | 9.5% | 31.2 | 128.7 → 106.5 | 4/4 |
| Android · 500 + 128 | 531.7 | 480.0 | 4.4% | 23.8 | 172.3 → 145.5 | 2/4 |
| Windows · 500 + 128 | 496.2 | 469.6 | 4.6% | 22.8 | 171.4 → 144.9 | 4/4 |
| Android · 1000 + 5 | 713.0 | 664.8 | 5.0% | 35.8 | 318.2 → 272.4 | 4/4 |
| Windows · 1000 + 5 | 729.1 | 663.5 | 9.6% | 69.8 | 311.8 → 272.7 | 4/4 |
| Android · 1000 + 128 | 850.6 | 796.1 | 6.3% | 53.7 | 353.8 → 305.2 | 4/4 |
| Windows · 1000 + 128 | 843.8 | 794.5 | 5.6% | 47.2 | 352.1 → 306.5 | 4/4 |
| Android · 2000 + 5 | 1483.0 | 1388.1 | 6.4% | 94.9 | 708.0 → 606.9 | 4/4 |
| Windows · 2000 + 5 | 1447.9 | 1337.8 | 7.7% | 111.4 | 695.7 → 604.8 | 4/4 |
| Android · 2000 + 128 | 1617.3 | 1528.5 | 6.1% | 98.4 | 731.4 → 641.6 | 4/4 |
| Windows · 2000 + 128 | 1598.0 | 1522.6 | 5.2% | 82.0 | 734.5 → 625.9 | 4/4 |
| Android · 4000 + 5 | 2929.9 | 2660.8 | 8.9% | 261.0 | 1453.1 → 1269.4 | 4/4 |
| Windows · 4000 + 5 | 2911.4 | 2694.6 | 7.4% | 213.8 | 1457.8 → 1261.5 | 4/4 |
| Android · 4000 + 128 | 3019.9 | 2862.8 | 4.8% | 145.7 | 1482.8 → 1307.7 | 4/4 |
| Windows · 4000 + 128 | 3033.4 | 2882.1 | 3.8% | 116.9 | 1489.4 → 1304.0 | 4/4 |

4,000 楼新增 128 楼时，首扫仍完整计算 4,128 个候选，前后重扫各命中 4,128 个。候选扫描期间的 SHA-256 调用数（三次合计）从 24771 降至 8259。重扫各保留一次清洗配置摘要。这里没有计入独立的输入快照摘要和提交图校验，也不能从调用次数直接推算墙钟收益。

重扫循环的最长片段缩短，但整轮最长的浏览器长任务没有稳定缩短。全程仍逐条核对候选并按原有节奏主动让行。不能从本轮推断前台尾延迟、设备发热或存储峰值改善。下一步可另测只在准备和提交前复用同操作中逐字相同的规范正文摘要。存储层仍需独立重算，确认缓存的深复制暂时保留。

## 如何看表

- Android 360×751 触屏与 Windows 1280×720 桌面均为同机隔离 Edge 159.0.4402.78 模拟，使用内存模拟存储，不含真实 TT 进程、移动 CPU、闪存或网络。每次恢复第十轮完全相同的合成副本，启动后只追加一次，登记从 reconcile 到 ready，计时后再用独立设备冷读。每轮只跑一个登记，不叠加前台请求。

- 每个历史档先在两个模拟端各预热一对 H＋16 新增 128 楼。正式测试在固定端、历史、增量与批量下，交替跑原扫描与前缀复用。四对中原扫描先跑两对，前缀复用先跑两对。共 256 次正式计时、16 次预热、32 次 24 / 360 条消息共用测试档对照。另做不同消息变化与异常场景。

- 所有时长单位为 ms。箭头为原扫描 → 复用，两边分别取中位数。每对的节省为原值减复用值，降幅为节省除以原值，再取四对中位数。三扫合计先按轮相加。扫描从进入候选扫描函数到返回，含本轮见证核查和额外绑定检查，不包含独立的输入指纹、常规绑定和稳定边界计算，因此不与第十轮宽口径阶段直接相减。

## 全部组合的扫描时长

| 模拟端 · 历史 + 新增 | 批 | 首扫 | 提交前扫 | 提交后扫 | 三扫合计 | 三扫降幅 | 整轮 | 整轮降幅 | 更快对数 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Android · 500 + 5 | 16 | 62.6 → 63.7 | 33.7 → 22.2 | 33.0 → 21.6 | 129.7 → 108.3 | 17.8% | 327.7 → 301.1 | 8.1% | 3/4 |
| Android · 500 + 5 | 32 | 63.3 → 61.8 | 32.8 → 21.5 | 33.9 → 21.7 | 131.4 → 104.9 | 19.3% | 324.8 → 301.1 | 9.9% | 4/4 |
| Windows · 500 + 5 | 16 | 61.9 → 62.5 | 32.4 → 21.4 | 33.5 → 21.8 | 128.7 → 106.5 | 17.8% | 331.3 → 297.3 | 9.5% | 4/4 |
| Windows · 500 + 5 | 32 | 67.3 → 66.2 | 34.1 → 21.7 | 33.6 → 23.3 | 136.4 → 111.1 | 18.7% | 336.5 → 301.2 | 12.0% | 3/4 |
| Android · 500 + 128 | 16 | 75.4 → 77.8 | 46.7 → 31.9 | 48.2 → 33.8 | 172.3 → 145.5 | 14.7% | 531.7 → 480.0 | 4.4% | 2/4 |
| Android · 500 + 128 | 32 | 78.6 → 79.8 | 45.4 → 32.5 | 48.8 → 33.2 | 171.3 → 147.0 | 14.9% | 457.6 → 451.5 | 3.2% | 3/4 |
| Windows · 500 + 128 | 16 | 78.0 → 77.7 | 46.1 → 32.4 | 45.9 → 34.1 | 171.4 → 144.9 | 14.7% | 496.2 → 469.6 | 4.6% | 4/4 |
| Windows · 500 + 128 | 32 | 76.3 → 77.2 | 51.1 → 31.3 | 53.4 → 32.7 | 180.0 → 141.2 | 20.7% | 466.5 → 432.9 | 8.8% | 4/4 |
| Android · 1000 + 5 | 16 | 124.1 → 126.4 | 96.0 → 72.4 | 98.5 → 73.0 | 318.2 → 272.4 | 15.0% | 713.0 → 664.8 | 5.0% | 4/4 |
| Android · 1000 + 5 | 32 | 123.5 → 125.7 | 95.8 → 73.2 | 98.9 → 73.1 | 322.3 → 273.2 | 14.4% | 709.7 → 646.0 | 9.0% | 4/4 |
| Windows · 1000 + 5 | 16 | 122.6 → 124.0 | 95.6 → 73.7 | 95.1 → 72.8 | 311.8 → 272.7 | 13.4% | 729.1 → 663.5 | 9.6% | 4/4 |
| Windows · 1000 + 5 | 32 | 123.0 → 125.3 | 98.7 → 73.0 | 95.1 → 72.4 | 317.1 → 273.0 | 15.0% | 713.1 → 652.8 | 8.6% | 4/4 |
| Android · 1000 + 128 | 16 | 138.0 → 139.9 | 109.8 → 83.6 | 108.9 → 82.8 | 353.8 → 305.2 | 14.6% | 850.6 → 796.1 | 6.3% | 4/4 |
| Android · 1000 + 128 | 32 | 139.7 → 141.5 | 109.4 → 84.3 | 111.3 → 84.3 | 360.7 → 314.9 | 12.9% | 855.8 → 817.2 | 3.7% | 3/4 |
| Windows · 1000 + 128 | 16 | 139.4 → 138.2 | 106.5 → 84.0 | 107.6 → 84.2 | 352.1 → 306.5 | 13.6% | 843.8 → 794.5 | 5.6% | 4/4 |
| Windows · 1000 + 128 | 32 | 140.1 → 137.9 | 110.7 → 83.7 | 109.3 → 83.8 | 360.6 → 309.1 | 14.3% | 837.1 → 786.3 | 6.6% | 3/4 |
| Android · 2000 + 5 | 16 | 257.7 → 248.0 | 221.8 → 177.5 | 229.1 → 176.7 | 708.0 → 606.9 | 14.2% | 1483.0 → 1388.1 | 6.4% | 4/4 |
| Android · 2000 + 5 | 32 | 254.3 → 256.6 | 221.9 → 175.4 | 225.0 → 174.8 | 702.2 → 606.5 | 13.5% | 1464.9 → 1371.2 | 6.4% | 4/4 |
| Windows · 2000 + 5 | 16 | 248.5 → 254.4 | 222.9 → 175.6 | 219.8 → 175.0 | 695.7 → 604.8 | 13.7% | 1447.9 → 1337.8 | 7.7% | 4/4 |
| Windows · 2000 + 5 | 32 | 248.1 → 248.5 | 222.8 → 174.9 | 219.0 → 177.4 | 692.5 → 607.3 | 12.6% | 1451.9 → 1350.7 | 7.6% | 4/4 |
| Android · 2000 + 128 | 16 | 262.1 → 268.5 | 231.3 → 185.8 | 237.9 → 189.7 | 731.4 → 641.6 | 12.4% | 1617.3 → 1528.5 | 6.1% | 4/4 |
| Android · 2000 + 128 | 32 | 266.7 → 264.1 | 233.5 → 183.2 | 232.1 → 189.2 | 734.9 → 639.3 | 13.0% | 1600.6 → 1512.4 | 5.5% | 3/4 |
| Windows · 2000 + 128 | 16 | 261.4 → 257.8 | 233.8 → 184.7 | 234.7 → 184.6 | 734.5 → 625.9 | 14.2% | 1598.0 → 1522.6 | 5.2% | 4/4 |
| Windows · 2000 + 128 | 32 | 263.4 → 262.2 | 231.7 → 186.4 | 232.5 → 188.2 | 726.7 → 641.4 | 11.7% | 1569.4 → 1505.3 | 4.9% | 4/4 |
| Android · 4000 + 5 | 16 | 500.8 → 506.5 | 472.3 → 383.3 | 484.5 → 379.6 | 1453.1 → 1269.4 | 12.4% | 2929.9 → 2660.8 | 8.9% | 4/4 |
| Android · 4000 + 5 | 32 | 505.0 → 499.4 | 467.8 → 381.8 | 473.6 → 379.4 | 1448.7 → 1264.5 | 12.8% | 2858.0 → 2664.8 | 6.7% | 4/4 |
| Windows · 4000 + 5 | 16 | 501.5 → 503.7 | 480.2 → 382.4 | 477.6 → 380.7 | 1457.8 → 1261.5 | 13.2% | 2911.4 → 2694.6 | 7.4% | 4/4 |
| Windows · 4000 + 5 | 32 | 497.1 → 506.2 | 467.5 → 379.9 | 488.6 → 380.1 | 1455.2 → 1268.0 | 12.7% | 2883.4 → 2703.6 | 6.2% | 4/4 |
| Android · 4000 + 128 | 16 | 516.3 → 520.0 | 482.7 → 397.1 | 487.8 → 394.0 | 1482.8 → 1307.7 | 11.6% | 3019.9 → 2862.8 | 4.8% | 4/4 |
| Android · 4000 + 128 | 32 | 517.3 → 522.4 | 479.3 → 388.7 | 484.3 → 394.4 | 1482.8 → 1303.2 | 11.9% | 3009.4 → 2841.6 | 5.2% | 4/4 |
| Windows · 4000 + 128 | 16 | 515.2 → 520.3 | 487.2 → 390.8 | 483.7 → 392.9 | 1489.4 → 1304.0 | 12.3% | 3033.4 → 2882.1 | 3.8% | 4/4 |
| Windows · 4000 + 128 | 32 | 513.4 → 523.2 | 482.1 → 392.4 | 480.3 → 399.6 | 1479.1 → 1315.3 | 11.1% | 2989.5 → 2882.3 | 3.6% | 4/4 |

## 最长片段与浏览器长任务

每栏取四次实测中最大值。扫描片段沿用已有 maximumChunkMs，按每 50 个候选之间的墙钟时间计，含摘要等待，不含主动让行的等待、扫描外的前后检查及绑定。整轮长任务来自浏览器 PerformanceObserver，覆盖登记窗口内开始且被浏览器报告的主线程长任务，可能跨越阶段边界。横线表示无达到报告门槛的任务。两者都不是纯 CPU 时间。

| 模拟端 · 历史 + 新增 | 批 | 三次扫描最长片段 | 两次重扫最长片段 | 整轮最长可见长任务 | 三扫 SHA 次数 | 重扫合计命中 |
|---|---:|---:|---:|---:|---:|---:|
| Android · 500 + 5 | 16 | 4.14 → 2.14 | 4.14 → 0.25 | 66 → 62 | 3033 → 1013 | 1010 |
| Android · 500 + 5 | 32 | 3.22 → 1.79 | 3.22 → 0.25 | 76 → 65 | 3033 → 1013 | 1010 |
| Windows · 500 + 5 | 16 | 2.27 → 2.02 | 2.27 → 0.25 | 81 → 66 | 3033 → 1013 | 1010 |
| Windows · 500 + 5 | 32 | 3.13 → 2.80 | 3.13 → 0.19 | 79 → 63 | 3033 → 1013 | 1010 |
| Android · 500 + 128 | 16 | 5.55 → 2.64 | 5.55 → 0.47 | 98 → 88 | 3771 → 1259 | 1256 |
| Android · 500 + 128 | 32 | 3.86 → 3.67 | 3.86 → 1.35 | 86 → 101 | 3771 → 1259 | 1256 |
| Windows · 500 + 128 | 16 | 3.57 → 2.66 | 3.57 → 0.64 | 82 → 86 | 3771 → 1259 | 1256 |
| Windows · 500 + 128 | 32 | 4.89 → 2.94 | 4.89 → 0.43 | 94 → 84 | 3771 → 1259 | 1256 |
| Android · 1000 + 5 | 16 | 4.22 → 2.56 | 4.22 → 0.29 | 138 → 134 | 6033 → 2013 | 2010 |
| Android · 1000 + 5 | 32 | 4.52 → 2.23 | 4.52 → 0.38 | 137 → 123 | 6033 → 2013 | 2010 |
| Windows · 1000 + 5 | 16 | 3.10 → 2.64 | 3.10 → 0.44 | 145 → 122 | 6033 → 2013 | 2010 |
| Windows · 1000 + 5 | 32 | 11.84 → 2.38 | 11.84 → 0.38 | 152 → 121 | 6033 → 2013 | 2010 |
| Android · 1000 + 128 | 16 | 3.50 → 3.84 | 3.50 → 0.63 | 142 → 134 | 6771 → 2259 | 2256 |
| Android · 1000 + 128 | 32 | 4.29 → 2.89 | 3.73 → 0.59 | 150 → 150 | 6771 → 2259 | 2256 |
| Windows · 1000 + 128 | 16 | 3.08 → 1.94 | 2.24 → 0.61 | 137 → 137 | 6771 → 2259 | 2256 |
| Windows · 1000 + 128 | 32 | 3.03 → 3.47 | 3.03 → 0.74 | 142 → 171 | 6771 → 2259 | 2256 |
| Android · 2000 + 5 | 16 | 10.02 → 2.51 | 10.02 → 0.52 | 298 → 267 | 12033 → 4013 | 4010 |
| Android · 2000 + 5 | 32 | 3.21 → 2.61 | 3.21 → 0.53 | 263 → 265 | 12033 → 4013 | 4010 |
| Windows · 2000 + 5 | 16 | 5.27 → 5.59 | 5.27 → 0.35 | 308 → 244 | 12033 → 4013 | 4010 |
| Windows · 2000 + 5 | 32 | 2.77 → 3.30 | 2.77 → 0.36 | 284 → 257 | 12033 → 4013 | 4010 |
| Android · 2000 + 128 | 16 | 5.48 → 3.00 | 5.48 → 0.83 | 274 → 266 | 12771 → 4259 | 4256 |
| Android · 2000 + 128 | 32 | 4.03 → 2.42 | 3.50 → 1.77 | 286 → 298 | 12771 → 4259 | 4256 |
| Windows · 2000 + 128 | 16 | 21.56 → 2.15 | 21.56 → 0.45 | 253 → 290 | 12771 → 4259 | 4256 |
| Windows · 2000 + 128 | 32 | 3.88 → 3.44 | 3.88 → 0.86 | 269 → 265 | 12771 → 4259 | 4256 |
| Android · 4000 + 5 | 16 | 5.83 → 2.28 | 5.83 → 0.45 | 504 → 453 | 24033 → 8013 | 8010 |
| Android · 4000 + 5 | 32 | 3.64 → 2.19 | 3.64 → 0.32 | 458 → 464 | 24033 → 8013 | 8010 |
| Windows · 4000 + 5 | 16 | 3.67 → 3.55 | 3.67 → 1.02 | 505 → 506 | 24033 → 8013 | 8010 |
| Windows · 4000 + 5 | 32 | 4.35 → 2.33 | 4.35 → 0.39 | 493 → 502 | 24033 → 8013 | 8010 |
| Android · 4000 + 128 | 16 | 4.65 → 2.53 | 3.02 → 0.43 | 470 → 479 | 24771 → 8259 | 8256 |
| Android · 4000 + 128 | 32 | 4.53 → 2.71 | 4.53 → 0.33 | 473 → 515 | 24771 → 8259 | 8256 |
| Windows · 4000 + 128 | 16 | 4.02 → 2.55 | 3.19 → 0.42 | 538 → 542 | 24771 → 8259 | 8256 |
| Windows · 4000 + 128 | 32 | 4.70 → 3.62 | 2.86 → 0.30 | 475 → 516 | 24771 → 8259 | 8256 |

## 复用范围和失效点

- 在实验构建中利用原扫描器现有的候选读取和保存位置。只在同一个 TT 登记操作内保留一代有界前缀，最多 8,192 个候选和约 4 Mi 个 UTF-16 码元的文本预算，二者任一到限即停止保存后续候选。通过弱键关联，操作结束主动释放。不保留宿主消息数组、楼层绑定、稳定楼数、快照或校验结果。

- 每次重新读取当前宿主消息并核对聊天、人物、叙事代次、清洗配置及格式指纹。逐条核对位置、选中内容与 swipe、正文、排除、楼标及下一用户见证。遇到首个变化即停止命中，之后的候选全部走原扫描。改动用户正文且见证不变时，只允许复用 foundation 候选，后续记忆来源校验保持原路。

- 每次仍分区、匹配、重算稳定边界及输入快照。发生绑定问题、前缀无法逐楼对齐、稳定性变化或跳过空候选时保守全扫。当前实验对存在迁移描述、别名或 Studio 反馈边界的聊天直接全扫，覆盖面比仅在见证发生改变时失效更窄。未知清洗配置及原生 ST 保留原扫描。

- 提交前后读取当前消息、根 revision / CAS、冲突后 winner 读取、可达图核对均沿用原逻辑。正文摘要复用和内部只读视图留待单独评审。第九轮的独立备份与恢复工具和原始回放数据未变，未新增迁移或清理，未解决同步共存超限。

## 变化及回退验证

下表使用 8 个 AI 候选的合成消息序列逐项修改，另有测试档和上限用例。重算起点按本次候选编号从 1 开始，横线表示当前候选均已复用。每项均与全扫逐字段比较，并核对输入指纹和内容异常。

| 变化 | 命中 | 重算起点 | 原因 |
|---|---:|---:|---:|
| unchanged | 8 | — | same |
| equivalent-array | 8 | — | same |
| old-ai | 2 | 3 | body |
| display-body | 2 | 3 | body |
| swipe | 2 | 3 | swipe |
| swipe-same-text | 2 | 3 | swipe |
| exclusion | 2 | 3 | exclusion |
| insert-pair | 2 | 3 | body |
| delete-pair | 2 | 3 | body |
| insert-before-ai | 2 | 3 | position |
| reorder | 2 | 3 | body |
| remove-witness | 2 | 3 | witness |
| changed-witness | 2 | 3 | witness |
| witness-without-date | 2 | 3 | witness |
| date-stable-name | 8 | — | same |
| user-text-only | 8 | — | same |
| anchor | 2 | 3 | anchor |
| foreign-anchor | 0 | 1 | marker |
| duplicate-anchor | 0 | 1 | binding |
| invalid-anchor | 0 | 1 | marker |
| sanitizer | 0 | 1 | scope |
| generation | 0 | 1 | scope |
| identity | 0 | 1 | scope |
| different-chat | 0 | 1 | scope |
| migration-descriptor | 0 | 1 | migration |
| migration-alias | 0 | 1 | alias |
| studio-feedback | 0 | 1 | studio |
| studio-removed | 0 | 1 | initial |
| alias-removed | 0 | 1 | initial |
| unknown-cleaner | 0 | 1 | config |
| fresh-operation | 0 | 1 | initial |
| release | 0 | 1 | initial |
| raw-empty | 0 | 1 | skipped |
| append-tail | 8 | 9 | end |
| truncate-tail | 6 | — | truncated |
| studio-pending | 0 | 1 | stability |
| ST-no-TT | 0 | 1 | nonTT |
| parallel-B | 1 | 2 | witness |
| parallel-C | 4 | 5 | witness |
| row-limit | 8192 | 8193 | end |
| text-limit | 1 | 2 | end |

另有 200 次有固定种子的连续混合变更。以下 32 对从共用档进入真实插件登记路径，分别在 committing 进度保存后、根写入确认后改动合成聊天。原路径和复用路径分别核对状态、根修订、checkpoint、root、冷读 reachable。对于本应阻止提交的情况，按与原路径一致的 stale / 复查或后续恢复行为判定。

| 模拟端 | 触发点 | 事件 | 第一次返回 → 最终 | 根写数 | 各次命中 / 原因 |
|---|---:|---:|---:|---:|---:|
| Android | before | none | ready → ready | 1 | 0/initial，17/same，17/same |
| Android | before | user | ready → ready | 1 | 0/initial，17/same，17/same |
| Android | before | ai | stale → ready | 1 | 0/initial，2/body，0/initial，0/binding，0/initial |
| Android | before | swipe | stale → ready | 1 | 0/initial，9/swipe，0/initial，0/binding，0/initial |
| Android | before | exclude | stale → error | 0 | 0/initial，2/exclusion，0/initial |
| Android | before | excludeNew | stale → ready | 1 | 0/initial，12/exclusion，0/initial，17/same，12/exclusion |
| Android | before | remove | stale → ready | 1 | 0/initial，2/body，0/initial，0/binding，0/initial |
| Android | before | insert | stale → ready | 1 | 0/initial，2/swipe，0/initial，0/binding，0/initial |
| Android | before | witness | stale → ready | 1 | 0/initial，2/witness，0/initial，17/same，17/same |
| Android | before | duplicate | needsReview → needsReview | 1 | 0/initial，0/binding，0/initial |
| Android | before | studio | stale → ready | 1 | 0/initial，0/studio，0/studio，0/studio，0/studio |
| Android | before | switch | stale → stale | 0 | 0/initial |
| Android | after | user | ready → ready | 1 | 0/initial，17/same，17/same |
| Android | after | ai | ready → ready | 2 | 0/initial，17/same，2/body，0/binding，0/initial，0/binding |
| Android | after | witness | ready → ready | 2 | 0/initial，17/same，2/witness，17/same，17/same，17/same |
| Android | after | swipe | ready → ready | 2 | 0/initial，17/same，9/swipe，0/binding，0/initial，0/binding |
| Windows | before | none | ready → ready | 1 | 0/initial，17/same，17/same |
| Windows | before | user | ready → ready | 1 | 0/initial，17/same，17/same |
| Windows | before | ai | stale → ready | 1 | 0/initial，2/body，0/initial，0/binding，0/initial |
| Windows | before | swipe | stale → ready | 1 | 0/initial，9/swipe，0/initial，0/binding，0/initial |
| Windows | before | exclude | stale → error | 0 | 0/initial，2/exclusion，0/initial |
| Windows | before | excludeNew | stale → ready | 1 | 0/initial，12/exclusion，0/initial，17/same，12/exclusion |
| Windows | before | remove | stale → ready | 1 | 0/initial，2/body，0/initial，0/binding，0/initial |
| Windows | before | insert | stale → ready | 1 | 0/initial，2/swipe，0/initial，0/binding，0/initial |
| Windows | before | witness | stale → ready | 1 | 0/initial，2/witness，0/initial，17/same，17/same |
| Windows | before | duplicate | needsReview → needsReview | 1 | 0/initial，0/binding，0/initial |
| Windows | before | studio | stale → ready | 1 | 0/initial，0/studio，0/studio，0/studio，0/studio |
| Windows | before | switch | stale → stale | 0 | 0/initial |
| Windows | after | user | ready → ready | 1 | 0/initial，17/same，17/same |
| Windows | after | ai | ready → ready | 2 | 0/initial，17/same，2/body，0/binding，0/initial，0/binding |
| Windows | after | witness | ready → ready | 2 | 0/initial，17/same，2/witness，17/same，17/same，17/same |
| Windows | after | swipe | ready → ready | 2 | 0/initial，17/same，9/swipe，0/binding，0/initial，0/binding |

## 安全回归与边界

- 变化测试中，提交前强制排除已有摘要的旧楼，两条路径都先返回 stale，后续登记触发旧有保护并进入 error，根写入为零，冷读全图与起点一致。排除尚无摘要的新增楼时，两条路径均重新登记成功，核对了检查点中的排除标记。重复楼标在两条路径均进入 needsReview。中途切换聊天不能把旧操作的结果写到新聊天。

- 初次 Studio 待处理状态测试发现，连续触发回退时后续原因会覆盖第一次触发原因。仅修正原因记录后，复测了定向变化、混合变化、登记过程变更、存储与相邻回归。另复测两端共用档 32 次。性能矩阵沿用诊断记录修正前的构建，已重建核对其摘要，所有正式计时均未触发回退。

- 304 次普通登记均核对根 CAS、楼层和记忆数量、批次、冷读无写入。每个起点和新增量对应的根、检查点和冷读可达图摘要逐项一致，完整图也与第十轮相同。相同批量下两条路径的模拟读写次数一致。另有 48 项存储安全回归、459 项基础层、迁移、分支和导入导出回归通过。

- [TT 正式版 2.5.1](https://github.com/Darkatse/TauriTavern/releases/tag/v2.5.1) 为兼容基线，涉及扩展来源确认和 Agent 并发记录修复。[扩展存储契约](https://github.com/Darkatse/TauriTavern/blob/v2.5.1/docs/API/Extension.md#L283-L288) 没有跨键事务保证。[原生 ST 1.20.1](https://github.com/SillyTavern/SillyTavern/releases/tag/1.20.1) 仅验证无 TT 能力的扫描回退及原生风格模拟后端。TT-QA v1 的 11 项文件摘要已核对，覆盖 CHAT-01、CHAT-04 数据层、STORE-01、STORE-02 和 PERF-01 追加部分。两端真机、真实同步、原生 ST 实例和 UI 未测。

## 复现

在 experiment/tt-page-peak-25 的 experiments/tt-cow 中运行，基础提交 76ffcdd，保留第十轮的输入与已有实验改动。使用相同 Node 24、Vite、Playwright 与本机 Edge 路径，$old 为原合成副本目录，$d 为新隔离输出目录。命令中的 TT_FIXTURE_ROOT、CHROMIUM_PATH 和 PLAYWRIGHT_ENTRY 沿用第十轮设置。

```powershell
node browser11.mjs "$old" "$d/qa2.jsonl" qa
node browser11.mjs "$old" "$d/full.jsonl" full
$env:LAB11_COMPARE="1"
node --import ./loader11.mjs cases11.mjs "$old" "$d/cases.json"
$env:LAB11_COMPARE="0"
$env:QQJ_TEST_PACKED="1"
$env:QQJ_LAB_MODE="runsHot"
node --import ./loader11.mjs --test --test-concurrency=1 --test-reporter=spec round8.test.mjs round7.test.mjs round6.test.mjs round5.test.mjs *> "$d/safety.log"
$env:QQJ_TEST_PACKED=$null
$env:QQJ_LAB_MODE=$null
node --import ./loader11.mjs --test --test-concurrency=1 --test-reporter=spec ../../tests/v3-foundation.test.mjs ../../tests/chat-memory-migration.test.mjs ../../tests/v3-chat-fork.test.mjs ../../tests/memory-transfer-graph.test.mjs ../../tests/memory-transfer.test.mjs *> "$d/adjacent.log"
node summarize11.mjs "$d" "$d" cases.json safety.log adjacent.log
```
