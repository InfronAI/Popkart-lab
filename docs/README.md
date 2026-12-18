# 文档导航

本项目当前聚焦 **从 i5gs 原始 KSV 提炼 16ms 原生教师与端到端神经教师模型**。

| 想了解的内容 | 文档入口 |
| --- | --- |
| 当前教师提炼的核心决策、训练优化方案适用性评估与避坑清单 | [i5gs 教师提炼决策索引](decisions/README.md) |
| KartSim 16ms 确定性、1587 三口径审计、叠键 `29`/`61` 与拖漂加速机理 | [底层物理基准与驱动机理](decisions/i5gs-physics-and-mechanics.md) |
| v2 整局两圈原生重建、多起点硬化与 16ms 闭环神经教师 | [教师重建 v2 与 16ms 神经教师](decisions/i5gs-teacher-v2-reconstruction.md) |
| i5gs 原始 KSV 逐圈指标与教师提炼原则 | [i5gs 示范基准与原则](i5gs-principles.md) |
| 环境安装、启动工作台与复现教师重建/神经教师训练 | [启动与复现实验](reproduce.md) |
| 上游 KartSim 升级、检查点兼容与隔离维护 | [维护说明](maintenance.md) |
| 训练台界面、试玩与实时遥测回放 | [工作台记录](workbench.md) · [回放与遥测](replay-and-telemetry.md) |

## 检索研究记录

从项目根目录运行 `npm run history -- <关键词>` 可按组合关键词检索 `docs/` 下所有 Markdown 决策与实验记录：

```sh
npm run history -- 首弯 叠键 拖漂
npm run history -- Fourier DAgger
```
