// One source per entry lets the reader trace a technique back to its implementation or audit.
const highway = 'experiments/highway/';
const command = name => highway + 'search/' + name + '.mjs';
const native = name => highway + 'native/' + name;
const train = name => 'experiments/training/' + name + '.mjs';
const lab = name => 'apps/training-lab/src/' + name + '.mjs';
const decisions = name => 'docs/decisions/' + name + '.md';
const experiments = decisions('wr1636-sub90-experiments');
const plan = decisions('wr1636-sub90-plan');

export const stages = ['数据输入', '候选生成', '联合优化', '验证与反馈'];
export const nodes = {
  archive: {
    title: '历史轨迹库', label: '1636 · 8 ms 按键', icon: 'archive',
    intro: '1636 从 WR 原生按键起步。每轮可从库中选多条路线借用快段，完赛复验后再入库。只借按键，车态从起点连续跑出。',
    output: '按键种子、可借用的快段和基准截面',
    methods: [
      ['玩家录像同位复跑', '用各自的车型和原生步长复跑 11 组外部按键，按赛道同一位置检查速度、路线和氮气库存。', highway + 'diagnostics/compare-highway-rivals.mjs'],
      ['原生边沿还原', '保留同一步内按下与松开的先后顺序，复现 1636 黄金教师。', command('build-wr1636-teachers')],
      ['多供体选段', '对齐 WR00 与 WR01–10 的速度、横向位置和库存，选择可接入的输入。', command('splice-1636-record')],
      ['分圈交叉与输入移植', '让第一圈和第二圈交换指定弯段的输入，在实际入口重新试跑。', highway + 'tuning/combinations/cross-highway-lap-inputs.mjs'],
      ['历史路线回灌', '将复验通过的整圈输入保存为下一轮父方案，同时保留并行分支。', experiments],
    ],
  },
  beam: {
    title: '并行束搜索', label: 'CPU · Metal · CUDA', icon: 'branch',
    intro: '一次保留多条候选路线，在下一个门重新排序。让走线、库存和 EX 状态不同的分支都能继续。',
    output: '多个可续跑的前缀和分段出口',
    methods: [
      ['从零宽束与精细束', '从起点分块生成动作，也可贴着已有路线做细粒度束搜索。', command('scratch-beam-1636')],
      ['参考轨迹细化', '从历史教师出发，在局部动作块中扩展与筛选改动，再比较整圈。', command('beam-wr1636-record')],
      ['宏动作与 MAP-Elites', '在直道门按氮气库存、EX 和横偏分桶，保留各类路线的优胜者。', command('macro-beam-1636')],
      ['站点同步动态规划 DP', '在相同进度门比较多条路线，用供体按键和局部增量向后扩展。', native('station_beam1636.cpp')],
      ['混合步长搜索', '先组合 8 / 16 ms 动作，再回到 8 ms 原生输入，逐步修整。', native('solve1636.cpp')],
      ['Metal 多路进化', 'GPU 并行比较移植片段，分阶段约束位置、速度和资源。', native('metal_evo1636.mm')],
      ['CUDA 束搜索与 Pareto 保留', '利用分桶和 EX 门控保护资源充足的候选，减少按瞬时领先过早淘汰。', native('cuda/cuda_beam1636.cu')],
      ['扇区削帧扫描 Shaver', '逐扇区尝试缩短一帧，再检查能否恢复出口状态。', native('cuda/cuda_shaver1636.cu')],
      ['长前瞻与碰撞引导修复', '一组保留干净完赛，另一组回到首次碰撞前定向修改，再向起点扩展搜索窗口。', native('cuda/cuda_horizon1636.cu')],
    ],
  },
  relay: {
    title: '跨弯连续搜索', label: '滚动前瞻 · 接续修复', icon: 'route', status: '当前',
    intro: '1636 用库中按键生成新走法，无需每轮读原始录像。比如 Maple 沿用 Jade 的起步，参考 Lumen 重调后段，一次快了两帧。',
    output: '可独立复跑的完整按键序列',
    methods: [
      ['滚动窗口与链式 ES', '用重叠窗口保留前段的真实车态，每次只提交已经验证的部分。', command('chain-es-1636')],
      ['自由线与参考线多束接力', '同时保留偏离参考、接近参考和贴近父方案的分支。', command('beam-es-1636')],
      ['ChainLock 分段锁定', '逐段压低出口差异，修复拼接时方向、侧滑与速度的不连续。', native('cuda/cuda_chainlock1636.cu')],
      ['连续小喷窗口修复', '从 55p1 漏喷前回退，61l1 恢复 6564、6625、6687、6749 四次实际小喷。63l1 继续跑完两圈，追平 1:30.224。', experiments],
      ['按同一位置比较跨圈收益', '545e1 从旧路线重调首圈上桥前的三喷。在相同位置比较领先时间、横向偏差和车速，逐弯检查下一个小喷和氮气库存。首圈快 8 ms，第二圈保住领先。', experiments],
      ['把两跳的优势带到终点', '586b1 从第二圈上坡开始调整方向，两跳都落主路。接回末弯两喷后，比 573i1 提早约 0.84 ms 过终点，刚好跨过一个 8 ms 的计时刻度。', experiments],
      ['提前四喷，带两罐过线', '833i1 调整首圈第二跳落地后的回正时机，把过线前后三秒内的四次小喷各提前 8 ms。跑完次圈上坡和桥上两次充能，最终把领先带到终点。', experiments],
      ['同时检查漂移和下一喷', '车头方向相近，下一次漂移也可能晚起。840g1 逐弯检查能否再次起漂、何时能喷，以及喷完有没有氮气。用两圈连续复跑确认 1:30.200。', experiments],
      ['分段交换末弯按键', '将 840g1 和 CUDA v63 的末段切成五块，连同两种前段共试 64 种组合。只换出弯方向，约早 0.44 毫秒过线。接上后面的转向可早约 0.76 毫秒，整场计时仍是 1:30.200。', experiments],
      ['跟踪桥上的领先', '第二圈从桥上到下坡，把三次开氮各推迟 0.168 秒，并配合调整转向。937o1 在桥尾领先约 3.07 毫秒，出下坡右弯只剩 0.46 毫秒。第一跳落地后已经落后，最终跑平 1:30.200。', experiments],
      ['末弯转向与开氮交叉对照', '两喷都提前 0.064 秒，再固定方向键比较最后一罐。第一套转向提前开氮跑出 1:30.312，按原时机开氮会撞墙。第二套转向从 1:30.328 提到 1:30.320，只快了 0.008 秒。两套都没追上纪录。', experiments],
      ['跨圈借转向，保留三喷', '上桥前整段照搬首圈按键，18 条里有 17 条漏掉第一喷。977b1 保留次圈的三次小喷和开氮节奏，在第三喷前借首圈的转向。到桥尾领先约 12.4 毫秒，跑完两圈用时 1:30.192。', experiments],
      ['用接地车轮筛选落点', '除了看落点，还比较刚落地时哪些车轮碰到路面。977b1 的第一跳有三个车轮先触地，第二跳有一个，第二次落地后仍领先约 7.4 毫秒。还要跑到终点，才能确认是否更快。', experiments],
      ['分开试收漂和四喷节奏', '沿用 980a1 的转向，试了 1,652 组时机组合。含原跑法在内，50 组保住四喷和开氮，沿用后面的按键只有 8 组跑完，全部平纪录。', experiments],
      ['把收漂和转向一起调', '第四喷后提前 16 毫秒收漂，配合调整转向，991b1 跑平 1:30.192。另一条路线一度快约 3.9 毫秒，为了蹭到最后一次充能需要改线，跑完最快是 1:30.232。', experiments],
      ['逐段替换终点前的转向', 'CUDA v65 跑到 1:30.200。把最后一罐对齐，在 980a1 冲线前的 1.36 秒内逐段换用它的方向键。14,535 种替换里，995a1 只提前约 0.002 毫秒过线，仍为 1:30.192。', experiments],
      ['分开调整桥上的三次开氮', '先固定桥头的第一罐。只把桥尾一罐提前 0.16 秒，或把第二、第三罐各提前 0.08 秒，调好转向后都跑到 1:30.200。第二罐晚用 0.008 秒的路线错过最后一次充能轻擦，跑到 1:30.256。', experiments],
      ['比较补 EX 前后的得失', '首圈上坡前，靠右弯轻擦多攒一次 EX。一条路线在两喷之间快了 15 公里/小时，到同一位置却晚了约 43 毫秒。能在上坡再次开出 EX 的路线，过坡后最快仍慢约 52 毫秒。', experiments],
      ['交叉试跑两跳和冲线的方向键', '把 CUDA v66 初版和 980a1 末段的 12 处差异逐个组合，4,096 组都没能更早过门。再借用桥段试验中两条路线的末段转向，1022c1 过门早约 0.0015 毫秒，正式成绩仍为 1:30.192。', experiments],
      ['按四喷后的车态找重复路线', '次圈首弯只改四次小喷的时机。44,902 组里，768 组保住四喷、两罐和双加速。原转向能跑完的 48 组全部平纪录，双加速后检查的 26 项车态也完全相同。', experiments],
      ['把首弯转向和四喷接到坡后', '连同入弯方向和起漂一起调。带两罐出弯的路线一度早约 2.2 毫秒。上坡开 EX 再接两喷，六条路线里最快的仍晚约 0.12 毫秒。', experiments],
      ['对齐两跳落点和末弯转向', 'CUDA v66 更新版在第二跳仍落到主路，横向落点移了约 75 厘米。借用 1022c1 最后一罐前后的转向，再微调冲线方向。1036f1 比 1022c1 早约 4.91 毫秒过门，还没跨过下一次计时。', experiments],
      ['用同一落点复查冲线方向', '将 18:15 的 CUDA v66 与三条旧路线交叉试跑，只换末弯第一喷之后的方向。32,257 组中，1037a1 过门最早，只比这份 v66 早约 0.004 毫秒。', experiments],
      ['把过线后的第一罐和第一喷配对', '次圈第一罐提早 0.024 秒，第一喷也提早 0.08 秒。首弯后曾领先 2 毫秒，过了上坡反而落后 4.77 毫秒。只提早开氮，还可能把第一喷变成误用第二罐。', experiments],
      ['在收漂时检查下一喷', '有条路线出弯快了 1.45 毫秒，却没攒出下一喷。等到下一弯才补救，落后了约 62 毫秒。改成收漂时就检查下一喷还能不能按时用出，才保住了车速。', experiments],
      ['检查末弯少等一会儿能否更快', '固定转向试了 53,360 组两喷和开氮时机，38 组跑完。重调转向后，把两喷和开氮一起提前 0.024 秒，终点反而晚了 3.37 毫秒。', experiments],
      ['从飞坡落点追到最后一次补气', '试了 45,600 组飞坡前的加速时机。重调转向后，1064f1 末弯前快了约 1.47 毫秒，补气却晚了约 0.61 秒。调整收漂和第二喷后，1069a1 跑到 1:30.208，仍慢 16 毫秒。', experiments],
      ['跨圈移植与重接', '只平移按键，用真实出口重跑交界区。被借用路线的车态不会被复制。', command('splice-rejoin-1636')],
      ['CUDA 供体桥接 Teleport', '搜索抵达供体入口的按键，再移植片段，逐步检查边沿和后段状态。', native('cuda/cuda_teleport1636.cu')],
      ['断链修复与回退', '遇到硬撞、断喷或库存不足，回到更早的输入窗口重新接续。', command('repair-chain-1636')],
      ['成组移动加速时机', '联调小喷、氮气、双加速与 EX 的相对时差，用实际触发时刻评分。', experiments],
      ['弯心与加速覆盖对照', '同一起点分组改变弯心目标，一组固定喷气，另一组顺延小喷、用氮和双加速。过桥后继续比较两圈成绩。', experiments],
      ['保留关键漂移区间', '49m 和 49n 提前结束漂移。49s 至 49u 保留第 10319 到 10393 行的转向，调整前后按键并检查第六次充能微擦。', experiments],
      ['末段入弯配对试验', '16 个相同入口分别试跑两种评分方式。优先抢进度的路线在第 10092 截面全部领先，到第 10313 截面全部落后于更重视出口车态的一组。', experiments],
      ['从终点反查末段', '从冲线开始向前扩大窗口，用完整完赛时间选优。', command('window-finish-1636')],
    ],
  },
  verify: {
    title: '双圈复验', label: 'KartSim · 归档回灌', icon: 'check',
    intro: '从标准起点独立再跑两次。记录整步时间、硬撞、充能微擦和复位，按键与回放一起入库。',
    output: '复验摘要、JSON、BIN、KSV 与回放',
    methods: [
      ['逐帧跨引擎核验', '比对 C++ 与 KartSim 的位置、速度、槽量等 26 项。还原输入后再验。', experiments],
      ['独立双复跑', '验证两圈完赛、终点位置差及碰撞分类。整步计时决定纪录。', native('verify-and-save-1636.mjs')],
      ['导出与有序按键往返', '检查每步边沿容量和压缩前后的按键语义，单列导出兼容性。', lab('kartweb-export')],
    ],
  },
  compare: {
    title: '同位截面对照', label: '距离 · 速度 · 库存', icon: 'plot',
    intro: '用同一位置的截面比较两圈和历史快段，把绕远、掉速及库存差异分开。分段最快值不能直接相加。',
    output: '最值得重搜的窗口与入口条件',
    methods: [
      ['同位置插值与时间分解', '按参考车的速度方向作垂线，比较实跑路径长度与水平速度。', highway + 'diagnostics/compare-wr1636-sectors.mjs'],
      ['历史分段动态规划', '逐步收紧相邻出口的车态约束，估计已有样本还有多少可迁移空间。', experiments],
      ['起步、漂移与碰撞遥测', '区分侧滑、收漂和贴墙充能，检查速度、计量槽及实际按键。', 'experiments/evaluation/analyze-exceed-collisions.mjs'],
      ['弯道与路面专项对照', '比较抓地、漂移、桥面、坡顶与落点。末坡左台阶试跑保留为负结果。', highway + 'diagnostics/compare-highway-techniques.mjs'],
    ],
  },
  evolve: {
    title: '进化与局部搜索', label: 'ES · LNS · 枚举', icon: 'tune',
    intro: '从整条走线到单行边沿，逐级改变搜索尺度。用模拟器检验每个修改能否保住后续的喷气和转向。',
    output: '备选弯心、事件排布和局部改动',
    methods: [
      ['规则参数进化', '早期用分弯规则、预瞄与控制参数生成候选，比较完整赛段表现。', command('evolve-highway')],
      ['动作偏置随机搜索', '先用单起点筛选动作偏置，再对入围策略做多起点复测和独立验证。', train('refine-actions')],
      ['同伦路线搜索', '在 1449 路线间逐步改变参考约束，寻找能接通的不同走线。', command('homotopy-1449-record')],
      ['网格扫描与成对枚举', '系统改变起漂、松漂、反打、用氮或 EX 触发时刻。', command('sweep-highway-sectors')],
      ['整场进化策略 Direct ES', '改变一组动作，直接比较连续两圈的实跑结果。', command('direct-es-1636')],
      ['后缀进化策略 Suffix ES', '固定前缀，试验后半程的多处变异能否减少冲线用时。', command('suffix-es-1636')],
      ['分段进化与自动拼接', '同时优化到达时间和出口误差，再把通过的片段接回后段。', command('segment-es-1636')],
      ['岛屿大邻域搜索 LNS', '从多组候选出发，跨窗口联合变异，再级联修复不可行的后程。', native('full_lns1636.cpp')],
      ['坐标下降与偶极调整', '扫描单个边沿、成对时移和相反方向脉冲，减少后续朝向漂移。', native('coord1636.cpp')],
      ['按车态变化配对转向', '先试单次转向，估计两次改动叠加后的车态，再实跑筛选。每组 5784 对，按估计值选取有 964 对通过接续条件，随机选取有 24 对。两组均未在第 10523 截面领先。', experiments],
      ['软约束与直接冲线优化', '临时保留速度快但有碰撞的候选，定向修复后只接受无硬撞的完整成绩。', command('tunnel-opt-1636')],
      ['桥段与飞坡专项整定', '调整贴墙距离、过桥转向、坡顶漂移和落地后的衔接。', highway + 'tuning/bridge-and-slope/tune-highway-bridge-slope.mjs'],
    ],
  },
  coverage: {
    title: '首圈上坡后连续五喷', label: '上坡 · 收漂 · 补气', icon: 'target', status: '下一步',
    intro: '两圈在这里都有五次小喷，首圈的 EX 更短。先沿用现有的充能路线，检查两圈各自怎样收漂，才能在下一喷前回正车身并补好气。',
    output: '五喷触发时机、补气先后、上桥速度和两圈成绩',
    methods: [
      ['用次圈收漂节奏试首圈五喷', '首圈从静止起跑，沿用自己的氮气和 EX。只借次圈的收漂、反打和回正节奏，每次喷完都检查下一喷能否及时触发。', plan],
      ['比较两次补气和上桥速度', '分别试原节奏和借来的节奏，比较坡后补气、开氮后的下一次补气，以及上桥时车速和方向。把仍领先的候选连续跑到两圈终点。', plan],
    ],
  },
  gate: {
    title: '出口筛选', label: '资源门控 · 续跑', icon: 'gate',
    intro: '检查下一弯真正需要的库存、出弯朝向和侧滑。淘汰只在单一截面领先、下游断喷或撞墙的候选。',
    output: '能继续通过下一弯的原生前缀',
    methods: [
      ['按车态和库存设门槛', '同时检查横偏、横向速度、朝向、可用氮气和充能状态。', highway + 'tuning/combinations/gate-highway-sector-block.mjs'],
      ['关键事件对齐', '对照实际触发而非仅按键时刻，识别小喷误变用氮与双罐失配。', experiments],
      ['相同车态共用后程', '完整模拟器状态和剩余按键逐字节相同才合并。59 组喷气组合从第 7872 步起可以共用一次后程试算。', experiments],
      ['延长前瞻与等预算对照', '固定父输入、种子和预算，追踪优势能否经过多个弯并到达终点。', experiments],
    ],
  },
  demo: {
    title: '录像与示范', label: '1587 · KSV 逐弯对照', icon: 'film', method: 'imitation',
    intro: '1587 提炼教师时，每个弯都对照 i5gs 原始录像的走线、侧滑和喷气。1636 刷圈复验后的按键也能成为新示范，直接用于训练。',
    output: '带位置、侧滑和加速事件的示范',
    methods: [
      ['KSV 分弯解析', '提取位置、方向、速度、侧滑、漂移和加速时序。', highway + 'core/i5gs-demonstration.mjs'],
      ['物理口径标定', '分别对照 stock 3955.56、pet800 4755.56 与诊断拟合 5340。拟合参数不进入主基准。', decisions('i5gs-physics-and-mechanics')],
      ['预瞄与参考转向', '按赛道进度查询前方轨迹，估计弯道转向和参考偏差。', highway + 'tuning/tune-i5gs-preview.mjs'],
    ],
  },
  inverse: {
    title: '逐弯教师反演', label: '16 ms · 前缀接力', icon: 'keys', method: 'evolution',
    intro: '从录像反推 1587 的原生按键。相邻弯复用已经跑过的前缀，继承速度、侧滑、槽量和库存。',
    output: '经过逐帧验证的原生教师',
    methods: [
      ['多池物理引导束搜索', '保留充能、极速、参考对齐、行为差异与总分五类前缀。', command('reconstruct-i5gs-teacher')],
      ['前缀复用与游程润色', '从上个弯实跑出口继续，移动连续按键段的边界，保留叠键反打。', highway + 'core/i5gs-teacher-solver.mjs'],
      ['分弯进化与复盘循环', '从分弯评价锁定薄弱路段，迭代生成候选和验收结果。', command('cycle-i5gs-reviewed')],
      ['零误差整圈复核', '独立回放，检查位置、漂移、侧滑方向相关性和喷气对齐。', highway + 'diagnostics/audit-i5gs-teacher.mjs'],
    ],
  },
  learn: {
    title: '闭环策略训练', label: 'BC · DAgger · PPO', icon: 'net', method: 'imitation',
    intro: '将按键教师蒸馏为根据实时车态驾驶的网络。早期强化学习和对比学习保留为历史路线。',
    output: '闭环策略和需要纠偏的偏离样本',
    methods: [
      ['监督微调 SFT 与对比学习', '早期从录像拟合动作，比较分弯优劣后继续更新。', train('fit-i5gs')],
      ['行为克隆 BC 与 Fourier 编码', '用赛道空间特征和动作记忆拟合按键，提高切换和短脉冲样本的权重。', train('train-i5gs-neural-teacher')],
      ['Clean Tube-DAgger', '收集闭环偏离时仍能安全贴线的样本，让教师重新标注并回训。', train('train-wr1636-neural-teacher')],
      ['PPO 强化学习', '工作台早期用策略采样、优势估计和裁剪更新训练。与两圈按键计时分列。', lab('policy')],
      ['锚定训练与纠偏', '保留已有策略作为锚点，在偏移车态中补充恢复样本。', train('anchored-training')],
      ['跨赛道迁移与蒸馏', '迁移已有模型，再用多赛道样本进行蒸馏和独立评价。', train('distill-tracks')],
    ],
  },
  test: {
    title: '闭环泛化验收', label: '扰动 · Holdout', icon: 'shield', method: 'recovery',
    intro: '把固定起点复现和未知起点泛化分开看。1636 的神经教师曾复现 1:31.296，图中两圈纪录来自原生按键。',
    output: '模型、独立通过率与失败分布',
    methods: [
      ['多起点硬化', '改变起点横移、朝向等条件，对偏移状态重新求解。', command('harden-i5gs-teacher')],
      ['独立 Holdout 验收', '对未参与训练的偏移统计完整通过、碰撞、首次分歧和成绩。', train('harden-wr1636-neural-teacher')],
      ['扰动恢复评测', '记录偏离后的恢复能力，定位需要重采样的区间。', 'experiments/evaluation/benchmark-recovery.mjs'],
      ['弯道与落地专项', '分开测起漂、松漂、落地和动作接续，再把结论反馈给动作生成。', lab('bend-training')],
      ['连漂入口与动作枚举', '固定已有入弯策略，比较松漂后再次起漂的等待时间和持键时间。', lab('repeat-training')],
    ],
  },
};

// Rows in the overview. Edges are also used to navigate predecessors and successors.
export const lanes = [
  ['archive', 'beam', 'relay', 'verify'],
  ['compare', 'evolve', 'coverage', 'gate'],
  ['demo', 'inverse', 'learn', 'test'],
];
export const edges = [
  ['archive', 'beam'], ['beam', 'relay'], ['relay', 'verify'], ['verify', 'archive', 'return'],
  ['archive', 'compare'], ['compare', 'evolve'], ['evolve', 'relay'],
  ['evolve', 'coverage', 'proposed'], ['coverage', 'gate', 'proposed'], ['gate', 'verify'],
  ['archive', 'demo', 'teacher'], ['demo', 'inverse'], ['inverse', 'learn'],
  ['demo', 'learn', 'native'], ['learn', 'test'], ['test', 'learn', 'return'],
];
export const techniques = Object.entries(nodes).flatMap(([node, item]) =>
  item.methods.map(([name, description, source]) => ({ node, name, description, source })));
