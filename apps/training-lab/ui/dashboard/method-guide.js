import { trainingMethods } from '../../src/training-methods.mjs';
import { $ } from './presentation.js';

const guide = {
  imitation: {
    fit: '核心主线 · 最高优先级',
    fitTone: '',
    intro: '当前 ROI 最高的主路径：将原生黄金教师压缩进零时钟依赖的端到端闭环神经网络（多频 Fourier 赛道空间编码 + Clean Tube-DAgger），已覆盖 1587（16ms，1:39.395）与 1636 光明骑士 迅（8ms，1:31.296 世界纪录 100% 复现）两条主线。',
    input: '1587 采用 71 维 16ms 观测；1636 旗舰路线升级为 90 维两圈无混叠多频 Fourier（最高频率 2048，波长 3.9m）+ 局部动作记忆，输出 5 头分解原生 8ms 边沿（含 L+R 叠键、出漂小喷、手动双喷与 EX 物理窗掩码）。',
    update: '先对黄金教师及零碰撞安全管廊轨迹做跳变/脉冲边沿加权行为克隆，再用 Clean Tube-DAgger 仅收集零碰撞贴线分歧帧迭代标注（1636 路线使用 Apple Silicon Accelerate 3 层 256 宽残差网络加速训练）。',
    evaluation: '1636（stock-1636 纯原生）已实现 11,412 步全自主 8ms 闭环两圈完赛 1:31.296（100.00% 复现世界纪录、快于 i5gs 3.650s、0 硬撞、0 分歧、0.000000m 复验）；1587（pet800）整局闭环 1:39.395（95.52%），前两弯独立 Holdout 达 25/25 (100%)。',
  },
  recovery: {
    fit: '推荐第二阶段 · 高性价比',
    fitTone: '',
    intro: '紧接 16ms 闭环神经教师之后的低成本加固方案：专门补足 280–315 km/h 高速贴墙时的轻微偏线拉回能力，避免连锁擦墙，且不破坏原版断位与连喷节奏。',
    input: '以高水准 16ms 闭环神经教师为父模型，在不同路段施加小幅转向或车速扰动，收集偏离中心线但尚未撞墙的恢复状态并由黄金管廊标注纠偏动作。',
    update: '联合最小化偏线恢复样本的分类损失与正常驾驶样本上的输出 KL/MSE 锚定损失，确保“能拉回”且“正常走线零退化”。',
    evaluation: '按同模型同起点配对检验受扰完赛率与最坏时间损失；旧版 24 组受扰场景中曾将最坏时间损失由 3.216s 压降至 1.232s，升级到 16ms 神经教师后可直接作为 PPO 微调前的稳健化底座。',
  },
  ppo: {
    fit: '仅限高起点微调 · 禁用从零开训',
    fitTone: 'muted',
    intro: '不适合从零探索世界级跑法，但极适合在 1636 闭环神经教师（1:31.296）完成之后，在随机发车偏移下做低学习率 + KL 锚定的轻量强化学习微调，在 290 km/h 弯 2 下坡分岔点自主寻找高通过率鲁棒走线。',
    input: '现有内置标准 PPO 采用 28/33 维观测、64ms（4 帧一决策）与 12/15 离散动作（缺叠键反打 29），存在精度与动作空间瓶颈；后续接入须迁移至 16ms 原生键码动作空间并绑定氮气库存经济奖励。',
    update: '基于 GAE + PPO 裁剪更新；从模仿起点续训时必须采用极低学习率（≤ 3e-5）并加入对教师策略分布的 KL 惩罚，防止高学习率破坏已有拖漂与备氮策略。',
    evaluation: '独立起点评估完赛率、碰撞与中位用时。历史对照显示：旧版 64ms PPO 续训时学习率 3e-4 会将成绩劣化至 2:56.032，降至 3e-5 才保住 2:30.192；故本项目明确“先精修教师与闭环蒸馏，最后再轻量 PPO 微调”。',
  },
  evolution: {
    fit: '已演进为 v2 物理引导束搜索',
    fitTone: '',
    intro: '旧版 19 弯人工参数规则进化（2:09.616）因表达力不足已淘汰；其演进形态为当前 v2 物理引导多样性束搜索 + IEEE-754 前缀检查点 + 多尺度游程润色，直接搜索 16ms 原生键码。',
    input: '直接面向 16ms 原生键盘掩码（含叠键 29/61、EX 64 与出漂小喷），以 i5gs 原始 KSV 全状态轨迹、桥前 2 罐备氮经济与零误断氮约束引导搜索，支持 --prefix 禁重置连续接力。',
    update: '8 核并行 5 池生态位束搜索（充能/极速/参考对齐/行为生态位/全局最优）+ 游程边界与逐帧坐标润色，并经官方 createKeyboardDrive 逐帧 0.000000m 复验。',
    evaluation: '已零碰撞连续打通城镇高速整局两圈（0→7,543.1m），经三轮迭代由 r1 1:43.810 (91.46%) → r2 1:40.929 (94.07%) 推进至旗舰版 r3 1:39.395（95.52%，第二圈净 48.964s / 95.98%，31 氮零误断对齐 96.0%，RMSE 4.74m）。',
  },
  bend: {
    fit: '机理验证工具 · 须接入连续体系',
    fitTone: 'muted',
    intro: '用于单点验证底层物理机理（拖漂 >50.19° 脱出力、叠键 29 不断漂、落地飘缓冲、出漂 0.5s 小喷窗口），不适合孤立调弯后直接拼接整场。',
    input: '固定车型与局部弯段，按 16ms 物理步执行原生按键并与 i5gs KSV 逐帧对齐，验证单次操作能否触发目标物理事件。',
    update: '在统一入口对比不同起漂时机、叠键反打时长与放氮衔接，明确物理边界（例如裸车 3955.56 起步推力硬差与喷氮期松 W 立即断氮机理）。',
    evaluation: '产出的机理结论直接沉淀为 v2 求解器的搜索约束与动作空间，而实际弯段优化一律通过 --prefix 继承真实前段车态执行。',
  },
};

const order = ['imitation', 'recovery', 'ppo', 'evolution', 'bend'];

export function renderMethodGuide() {
  $('method-index').innerHTML = order.map(id =>
    `<a href="#method-${id}">${trainingMethods[id]}</a>`).join('');
  $('method-guide').innerHTML = order.map(id => {
    const item = guide[id];
    return `<article class="panel method-card" id="method-${id}" tabindex="-1"><div class="panel-header"><h2>${trainingMethods[id]}</h2><span class="badge ${item.fitTone}">${item.fit}</span></div><p>${item.intro}</p>
      <dl><dt>训练输入</dt><dd>${item.input}</dd><dt>优化过程</dt><dd>${item.update}</dd><dt>评估与结果</dt><dd>${item.evaluation}</dd></dl>
      <a class="button small" href="#experiments-${id}">查看本方案实验记录 ↗</a></article>`;
  }).join('');
}
