# 维护与验证

## 开发入口

从根目录运行 `npm start`、`npm test` 或 `npm run check`。这三个入口调度 `apps/training-lab` 的本地训练台。工作台接受 `PORT`、`KART_AI_DATA` 和 `KART_AI_WORKERS`。开发第二个服务实例时，为它设置独立的数据目录，以免两个进程同时管理训练任务。浏览器使用的模块 URL 和 HTTP API 在本地模式与账号模式下保持一致。

`ui/dashboard` 管理任务列表、进展图及页面交互；`ui/drive` 管理驾驶反馈、物理复跑视图及视频导出；`ui/replay` 根据模拟时钟计算车辆姿态、漂移和加速状态，并绘制赛道和仪表。三者的浏览器入口由 esbuild 生成。修改这些源码后，在训练台目录执行 `npm run build:ui` 即可刷新页面。构建仅替换内容发生变化的文件，每个文件采用原子重命名。样式、HTML 和其余未拆包的页面仍可直接在 `public/` 中编辑。

## 实验和检查点

- `experiments/highway/core/highway-driving.mjs` 运行原生按键和两圈比赛。`candidates.mjs` 根据随机种子生成下一代。`scoring.mjs` 提供方案 ID、上中位数与逐场比较。`sector-edits.mjs` 生成逐弯变体和评分。数据写入集中在 `search/` 的命令入口。
- `experiments/highway/tuning/` 按桥面与斜坡、终点、其他弯道、转向和组合移植划分。诊断、调参和单次试验与长期搜索使用同一物理模拟器。参数中的相对路径按运行命令的工作目录解释。
- 比较重构前后的搜索时，将同一份 `search.json` 复制到两个临时目录，各跑一代。核对精英计划、验证起点逐场结果、历史和代数。通过版本迁移恢复时，历史精英的复验会增加实跑数。还可以从同一个冻结报告独立运行 `review-highway`，比较两份 `central.keys` 和逐弯结果。
- 改动搜索指纹时，在隔离目录验证历史记录后更新 `experiments/highway/search/highway-checkpoint-upgrades.json`。更改物理行为时，按实际兼容性决定是否需要新实验目录。

## 上游版本与安装

训练台的手写源码、测试和 npm 锁文件直接位于 `apps/training-lab/`。修改后运行项目测试，浏览器源码另执行 `npm --prefix apps/training-lab run build:ui`。安装按锁文件构建工作台，完全独立于上游自带的 kart-ai-lab 和历史补丁。

`./setup.sh` 默认在新目录检出已验证的 KartSim 物理版本。试验新版本时，在独立安装目录执行 `KARTSIM_REVISION=<提交SHA> ./setup.sh`。已有检出沿用其 HEAD，显式指定的提交必须与其匹配。安装按这个提交的 Git LFS 指针核对资源。上游仍提供物理模块、场景和原版数据；其模块接口变动时，需重新验证资源构建、`npm test` 和 `npm run check`。

## 模型与搜索指纹

模型签名记录规则、动作与观测版本、赛道资源、车辆、示范身份等信息。运行代码通过 esbuild 解析并规范化，再计算摘要。注释及等价排版不会导致模型失配。上游运行模块、物理数据和实际影响策略的本地代码（模拟器、策略、参考路线、EX 参考）继续参与校验。HTTP、界面和离线训练脚本可独立更新。规范化仅消除语法层面的差异，无法判定任意两个程序是否行为等价。

已核对旧模型在三个原验证起点的完整结果。中央及两个偏移的存档用时分别为 134768、139296、136912 毫秒，对应碰撞 14、18、16 次。`training-compat.mjs` 仅映射经过复跑的确切摘要。其他执行规则的变化继续触发兼容检查。

逐弯搜索的版本独立于模型签名。改变筛选目标时应使用独立结果目录。性能重构需要在隔离副本中对旧精英和验证起点重新物理仿真，逐字段对比通过才可加入升级映射。旧报告保留原评分含义。[历史归档](../archives/README.md)

主搜索默认使用历史加权协议；`KART_HIGHWAY_FITNESS=lexicographic` 在独立目录运行碰撞优先的对照。评分模式随检查点保存。[20 代对照和独立验证](decisions/search-evaluation.md)
