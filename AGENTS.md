# Popkart Lab 开发指南

本指南适用于项目根目录及其子目录。启动环境、浏览本地工作台和查看最新成绩的入口见 [README.md](README.md)。

## 修改代码时

- 新增训练或评估命令放在 `experiments/training/` 或 `experiments/evaluation/`。城镇高速命令按用途放在 `experiments/highway/search/`、`tuning/` 或 `diagnostics/`。这些目录中的命令按文件名自动发现，名称需唯一。可复用的驾驶、求解与评分函数放在 `experiments/highway/core/`，跨实验工具放在 `experiments/shared/`。
- 从项目根目录使用 `node bin/lab.mjs <命令> [参数]`。相对的实验输出路径按调用者的工作目录解释。读取随源码分发的文件时，用 `import.meta.url` 相对定位。
- 工作台接口位于 `apps/training-lab/src/`。浏览器端改动按用途进入 `ui/dashboard/`、`ui/drive/` 或 `ui/replay/`。对应的构建产物为 `public/app.js`、`public/drive.js` 和 `public/telemetry-scene.js`。
- 工作台源码直接维护在 `apps/training-lab/`，KartSim 提供物理与原版资源。上游升级、兼容性映射与隔离安装见[维护说明](docs/maintenance.md)。新实验结果写入 `results/i5gs/teacher-v2/`，工作台数据默认在 `apps/training-lab/data/`。

## i5gs 教师提炼规范（v2）

当前唯一优先任务是从 i5gs 原始 KSV（`experiments/highway/references/village_R01_7.ksv`，车型 1587，速度档 7）逐弯提炼 16ms 原生教师与端到端神经教师模型。示范指标见[跑法原则](docs/i5gs-principles.md)，底层物理机理与三口径定义见[底层物理基准](docs/decisions/i5gs-physics-and-mechanics.md)，当前最新成绩与复现命令见[教师重建 v2](docs/decisions/i5gs-teacher-v2-reconstruction.md)。

- **逐弯连续、禁止重置车态**：先通过当前弯验收，再使用 `--prefix` / `--prefix-trim` 直接继承上一段真实跑出的车速、侧滑、氮气库存与槽量向下一弯推进。整场搜索、旧版 SFT/PPO 与对比学习保持暂停。
- **物理口径显式分离，禁止伪造物理**：始终明确标注 `stock (3955.56)`、`pet800 (4755.56)`（官方飞宠主基准）与 `fitted / fittedGarage (5340)`（诊断起步拟合上限），不得将诊断参数混入主基准或模拟器默认配置。
- **16ms 原生零误差复验**：每条产出的原生按键序列（含叠键反打 `29` / `61`）都必须经官方 `createKeyboardDrive` 独立逐帧复验，确认位置差为 `0.000000m`、零碰撞，并保留 `.json` 与 `.ksv` 产物。
- **全状态验收与闭环泛化**：验收同时检查分段时间、位置 RMSE、有符号侧滑角相关性、氮气/双加速对齐率及出口车态；通过单起点后，经 `harden-i5gs-teacher` 多起点硬化与 `train-i5gs-neural-teacher`（60 维 Fourier 编码 + Clean Tube-DAgger）在独立 Holdout 偏移上验收零碰撞闭环通过率。

## 研究记录

产生可复用的结论或新的分段里程碑时，更新 `docs/decisions/` 中对应文档（写明父方案、物理口径、量化指标、证据文件与适用范围），并同步更新[决策索引](docs/decisions/README.md)。保持记录精炼，及时清理被证伪或过时的中间产物。可用 `npm run history -- <关键词>` 检索已有记录。

## 验证命令

| 修改范围 | 从项目根目录执行 |
| --- | --- |
| 实验命令发现与旧入口兼容 | `npm run commands`、`node --test tests/project-layout.test.mjs` |
| 工作台或实验代码 | `npm test` |
| 浏览器界面 | `npm --prefix apps/training-lab run build:ui`，再打开受影响的页面 |
| 物理加载、训练依赖、模型持久化 | `npm run check` |

`npm run check` 会按本机赛道资源报告通过或跳过。记录验证结果时分别说明已执行的检查和跳过项。
