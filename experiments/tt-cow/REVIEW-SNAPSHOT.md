# 第十六轮独立审阅快照（不用于安装或正式同步）

基于 .25 d7d9ce8，原本地隔离分支 76ffcdd 及其后第 7–16 轮的现有实验文件。此次仅整理审阅快照，未改原实验的脚本或生产构建，未运行新实验。src 中三个变动是实验注入入口，不应作为正式插件功能合入。

完整 [第十六轮报告](ROUND16.md)，前轮报告与测试脚本同目录。原测量 JSON 以 `measurements.zip` 逐字节封装（11 文件，SHA-256 f1859b473a0df75b3d966d79855ce4b27ada2496c0682445ab1df765a4c0d1e9），为复跑请先将其解压到本目录。合成起点及本机独立跟踪原始日志仍需按各轮报告说明取得；本提交不是一键复跑包。

- `measurements-round10.json` SHA-256 `b8b897284087b509e09b39b36abc410c0fb47451716786c616fa560370ec6ec5`
- `measurements-round11.json` SHA-256 `b514395c0cb6101fde71774e2d0418c0ecd8c8de52d3a6749964b414137ed384`
- `measurements-round12.json` SHA-256 `4a55d41737085d9726eed75e2f6db8f3dc175cd2716b9b8526013ea7231e79da`
- `measurements-round13.json` SHA-256 `16d6a0d1e15d0418b1d499df3d43082c3dcdb74523f3158e6a88b718a27e8524`
- `measurements-round14.json` SHA-256 `baa374856fc0bc5c9d247f592699309be4b4fa6d5f1c49f0181636d50cd913f5`
- `measurements-round15.json` SHA-256 `dce332f7cb1efd46b0db1545b47c2b6b06dc5fa27b87f38b673119f5c322ccb8`
- `measurements-round16.json` SHA-256 `f6599075c0fdbcc016dd7eb99426d82b083d2cf5c596a8f1e14197c409292872`
- `measurements-round6.json` SHA-256 `7d12ebbf17935656e5bb08662d04e0380c7eed45ab27c91e8ade2a1ad8bb485f`
- `measurements-round7.json` SHA-256 `a4734cd0a51148b0f73d671c4d03a5610dad03773b7db19517e1ac3ca22058b4`
- `measurements-round8.json` SHA-256 `9351aa312ddf98428c3705d03335357398be8af6f73b56956968f26a74f1a68f`
- `measurements-round9.json` SHA-256 `370d0af2aac35d031deef06ade1135a98167d1ed8f8a4368dc5ccb839fe28df6`

已知边界：仅合成隔离数据；TT 2.5.1 / TT-Sync 2.6.0，Android 与 Windows 为浏览器模拟，不等于真机。原生 ST 仅回退模拟。未证明正式同步、413、跨库事务或真机功耗收益。第十七轮仍待按作者建议定位剩余长任务。
