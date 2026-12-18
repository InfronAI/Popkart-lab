# 启动与复现实验

## 1. 环境搭建与校验

准备 Node.js ≥22.15、npm、Python 3、Git 和 Git LFS，从项目根目录执行：

```bash
bash setup.sh
npm run check
npm test
```

启动本地训练台（默认监听 `http://127.0.0.1:8790`）：

```bash
cd apps/training-lab
KART_AI_WORKERS=1 npm start
```

## 2. 复现 i5gs 教师重建 v2 与 16ms 神经教师

示范原件为 [village_R01_7.ksv](../experiments/highway/references/village_R01_7.ksv)（SHA-256：`ca6fc4b772723364167f272d98e77e9880684528cbc3b21495353561383a8c50`）。从项目根目录依次运行：

```bash
# 1. 首弯原生 16ms 按键重建（官方飞宠 pet800 口径；加 --exact-maneuver true 启用严格双甩与出口回正约束）
node bin/lab.mjs reconstruct-i5gs-teacher results/i5gs/teacher-v2/bend1-pet800.json \
  --end-station 405 --profile pet800 --beam 40 --step 6 --polish 12 --workers 8

# 2. 零重置无缝继承首弯出口车态，连续重建第二弯左回头（0 -> 730m）
node bin/lab.mjs reconstruct-i5gs-teacher results/i5gs/teacher-v2/bend12-pet800.json \
  --end-station 730 --profile pet800 --prefix results/i5gs/teacher-v2/bend1-pet800.json \
  --beam 40 --step 6 --polish 12 --require-stock 0 --max-slip 82 --workers 8

# 3. 多起点联合硬化与 16 独立偏移复验
node bin/lab.mjs harden-i5gs-teacher results/i5gs/teacher-v2/bend12-pet800.json \
  results/i5gs/teacher-v2/bend12-pet800-hardened.json --rounds 24 --workers 8

# 4. 训练 71 维两圈无混叠 Fourier 编码 16ms 神经教师并在独立 Holdout 起点闭环复验
node bin/lab.mjs train-i5gs-neural-teacher results/i5gs/teacher-v2/bend12-pet800-hardened.json \
  results/i5gs/teacher-v2/neural-bend12-pet800 --bc-epochs 220 --dagger-rounds 4 --hidden 80

# 5. 整局两圈零重置连续重建（自动接力 19 分段，含桥前 2 罐备氮与零误断氮约束，支持断点续跑）
node bin/lab.mjs reconstruct-i5gs-full-race --profile pet800 --beam 48 --step 6 --polish 6 --workers 8
```

> **训练优化方案落地顺序**：详见 [决策索引](decisions/README.md) 与工作台 `#training-methods`——主线为「v2 物理引导束搜索精修整局 → 16ms 闭环神经教师（Clean Tube-DAgger）→ 扰动纠偏 → 16ms 原生动作空间低学习率 + KL 锚定 PPO 微调」。

所有命令均可通过 `node bin/lab.mjs --list` 查看完整列表；底层物理口径说明见 [底层物理基准与驱动机理](decisions/i5gs-physics-and-mechanics.md)。
