# Popkart Lab

Popkart Lab 是基于 KartSim 原生物理引擎的跑跑卡丁车训练与教师重建工作台，支持 16ms 原生键盘轨迹反演、端到端神经教师训练、以及 3D 实时回放与逐帧遥测分析。

[文档导航](docs/README.md) · [教师提炼决策索引](docs/decisions/README.md) · [1636 世界纪录与 8ms 神经教师](docs/decisions/wr1636-teacher-reconstruction.md) · [1587 教师重建 v2](docs/decisions/i5gs-teacher-v2-reconstruction.md)

## 当前主线：1636 世界纪录 8ms 闭环神经教师 & 1587 i5gs 教师 v2

项目已完成两条显式物理口径分离的教师体系：

- **1636 世界纪录路线（`stock-1636` 纯原生物理，8ms 原生边沿）**：基于 [world-records/1..10](experiments/highway/references/world-records)（`光明骑士 迅 / 1636`，速度档 `7`），经 [wr1636-runtime.mjs](experiments/highway/core/wr1636-runtime.mjs) 与官方 `kart-1636.json` 资产实现 10/10 比特级零误差本地复跑（`1:31.296` ~ `1:31.552`，`0.000000m` 复验，0 硬撞）；并通过 [train-wr1636-neural-teacher.mjs](experiments/training/train-wr1636-neural-teacher.mjs)（90 维双圈无混叠 Fourier 观测 + 5 头分解残差网络 + Apple Accelerate AMX + Clean Tube-DAgger）训练出自主两圈闭环神经教师 **`1:31.296`（100.00% 复现世界纪录、快于 i5gs 3.650s、0 硬撞、0 分歧、`0.000000m` 复验）**，产物位于 `results/wr-1636/`。
- **1587 i5gs 教师 v2（`pet800` 官方飞宠口径，16ms 原生键盘）**：从 [village_R01_7.ksv](experiments/highway/references/village_R01_7.ksv)（`疾影 迅 / 1587`）逐弯无重置反演打通整局两圈完赛 **`1:39.395`（95.52% vs i5gs，0 碰撞，31 氮零误断对齐 96.0%）**，对应 71 维两圈无混叠 Fourier 16ms 神经教师位于 `results/i5gs/teacher-v2/`。

详细物理口径对照与复现步骤见 [1636 世界纪录与 8ms 神经教师](docs/decisions/wr1636-teacher-reconstruction.md)、[底层物理基准](docs/decisions/i5gs-physics-and-mechanics.md) 与 [1587 教师重建 v2](docs/decisions/i5gs-teacher-v2-reconstruction.md)。

## 快速启动

环境要求：Node.js ≥ 22.15、npm、Python 3、Git 与 Git LFS。

```sh
# 首次安装：检出固定版本 KartSim、校验赛道资源并安装依赖
./setup.sh

# 启动本地工作台（默认 http://127.0.0.1:8790，可用 PORT 覆盖）
npm start
```

在工作台[录像学习](http://127.0.0.1:8790/#replays)页面可导入任意 `.ksv` 录像（包括原始示范与 `results/i5gs/teacher-v2/*.ksv` 重建回放），支持 3D 跟车、逐帧步进、速度/集气/氮气库存与按键对比。[复现实验指南](docs/reproduce.md)

## 常用实验命令

统一通过根目录 `node bin/lab.mjs <命令> [参数]` 调用（`npm run commands` 查看全部命令）：

```sh
# 1. 首弯原生 16ms 按键重建（官方飞宠 pet800 口径）
node bin/lab.mjs reconstruct-i5gs-teacher results/i5gs/teacher-v2/bend1-pet800.json \
  --end-station 405 --profile pet800 --beam 40 --step 6 --polish 12 --workers 8

# 2. 无重置无缝继承首弯出口车态，连续重建第二弯（0 -> 730m）
node bin/lab.mjs reconstruct-i5gs-teacher results/i5gs/teacher-v2/bend12-pet800.json \
  --end-station 730 --profile pet800 --prefix results/i5gs/teacher-v2/bend1-pet800.json \
  --beam 40 --step 6 --polish 12 --require-stock 0 --max-slip 82 --workers 8

# 3. 多起点硬化与 16 独立偏移复验
node bin/lab.mjs harden-i5gs-teacher results/i5gs/teacher-v2/bend12-pet800.json \
  results/i5gs/teacher-v2/bend12-pet800-hardened.json --rounds 24 --workers 8

# 4. 训练 60 维 Fourier 编码 16ms 神经教师并在 25 独立 Holdout 起点闭环复验
node bin/lab.mjs train-i5gs-neural-teacher results/i5gs/teacher-v2/bend12-pet800-hardened.json \
  results/i5gs/teacher-v2/neural-bend12-pet800 --bc-epochs 220 --dagger-rounds 4 --hidden 80
# 5. 整局两圈自动接力重建（18 分段 0 -> 7,543.1m，支持断点续跑）
node bin/lab.mjs reconstruct-i5gs-full-race --profile pet800 --beam 44 --step 6 --polish 6 --workers 8
```

## 目录导航

| 位置 | 用途 |
| --- | --- |
| [bin](bin) | [lab.mjs](bin/lab.mjs) 统一实验入口，[commands.mjs](bin/commands.mjs) 自动发现实验命令。 |
| [experiments](experiments) | `highway/core/` 物理求解与评分，`highway/search/` 教师重建与硬化，`training/` 神经教师与模型训练，`evaluation/` 评估与基准。 |
| [apps/training-lab](apps/training-lab) | 本地工作台：`src/` 服务与模拟器接口，`ui/` 仪表盘/试玩/3D 回放源码，`data/` 本地录像与任务数据。 |
| [KartSim](KartSim) | 上游原生物理与渲染客户端（固定版本检出）。 |
| [tools](tools) | `assets/` 场景与车辆资源构建，`research/find-history.mjs` 文档检索工具。 |
| [results](results) | 实验产物：`results/i5gs/teacher-v2/` 保存当前 v2 教师、KSV 回放与神经教师模型，`results/i5gs/teacher-reconstruction/` 保留底层物理审计基准。 |
| [docs](docs) 与 [tests](tests) | 精简后的研究决策、复现/维护文档与自动化回归测试。 |

## 开发与验证

```sh
npm run commands                       # 检查实验命令自动发现
npm test                               # 运行根目录布局测试与训练台全部测试
npm run check                          # 校验赛道物理加载、训练依赖与模型持久化
npm --prefix apps/training-lab run build:ui  # 修改浏览器界面后重新打包
```

开发约定见 [AGENTS.md](AGENTS.md)，上游升级与检查点兼容见 [维护说明](docs/maintenance.md)，工作台与回放功能说明见 [工作台记录](docs/workbench.md) 和 [回放与遥测](docs/replay-and-telemetry.md)。
