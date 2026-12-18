// 按已核实的两圈整步成绩排列。一个刻度只取一个代表方案，不以文件修改时间判定首创。
// 来源见 docs/decisions/wr1636-{teacher-reconstruction,sub90-experiments}.md。
export const snapshotDay = '2026.12.16';
export const targetMs = 89880;
export const tickMs = 8;
export const resultDir = 'results/i5gs/teacher-v2/stock-1636-sub90';
const nativeDir = 'results/wr-1636';

export const phases = [
  ['原生复跑与并行搜索', '用 WR00 校准物理。先找能缩短一帧的扇区，再锁定出口状态，逐段接回原路线。'],
  ['从末段走向跨圈', '把跳台、桥段和首圈末弯连起来搜索。再快的局部出口也要能接上下一段。'],
  ['重排连喷与库存', '从起步连喷到第一罐氮气，联合决定漂移和用氮时机。把不同路线的快段接到一起。'],
  ['两圈互借与局部修复', '比较两圈在同一地点的速度和车态，移植参考按键，再修复接缝。'],
  ['保住跨弯领先', '把次圈上坡、过桥、飞坡与冲线一起验收。用实际过门时刻区分同帧路线。'],
];

// 依次为整场毫秒数、代表方案、图谱环节、关键操作。每段第一项包含阶段边界。
const series = [
  [
    [90984, 'WR00', 'archive', '导入 8 ms 有序按键，KartSim 独立复跑建立两圈比较基线。'],
    [90976, 'CUDA v2', 'beam', '全赛道分扇区削时，锁定出口车态后用多卡 ChainLock 接续。'],
    [90968, 'CUDA v3', 'beam', '继续缩短扇区，逐段恢复后续车态，再对终局直接寻优。'],
    [90960, 'Metal v5', 'evolve', '把原先重叠消耗的氮气前移，利用小喷推力，再用 Metal 分段锁定与坐标下降精修。'],
    [90952, 'CUDA v6', 'beam', '从 Metal 路线接入双卡 CUDA，按 8 ms 输入粒度继续搜索。'],
    [90944, 'CUDA v7', 'beam', '双卡并行搜索再省一帧，按原生按键独立复验。'],
    [90936, 'CUDA v8', 'beam', '延续 GPU 逐帧突破，密集按键需另验导出兼容性。'],
    [90928, 'CUDA v9', 'beam', '连续四次整帧推进后的阶段基准，后续以这条路线比较跨弯收益。'],
  ],
  [
    [90920, 'CUDA v10', 'relay', '把首圈的时间优势接至后半程，修复两个输入片段之间的细微车态偏差。'],
    [90912, 'Bridge3', 'relay', '从第二圈跳台接到尾弯，调整落地与冲线。CUDA v11 另有同帧路线。'],
    [90904, 'Carry', 'relay', '跨过首圈终点，接入 v11 的次圈输入并连续复跑。'],
    [90896, 'Crest', 'relay', '继续重排跨圈动作，保住相对 v11 的两帧优势。'],
    [90880, 'Taper', 'evolve', '在第一圈桥前压缩两帧，保持后续路段可接。'],
    [90864, 'Mirror', 'relay', '把桥前提速应用到另一圈，两圈共比 Crest 快四帧。'],
    [90856, 'Rail', 'evolve', '重搜第二圈连续漂移和落地。首圈保持 46.104 秒。'],
    [90840, 'Rise', 'evolve', '首圈提前小喷，次圈仍跑出 44.752 秒。'],
    [90832, 'Glow', 'relay', '接续首圈中段，验证上一轮两帧的收益能保留到终点。'],
    [90824, 'Peak', 'evolve', '首弯提早小喷，调整落地后继续漂移的时机。'],
    [90816, 'Zen', 'evolve', '把次圈连续小喷与末弯一起优化。'],
    [90808, 'Inlet', 'relay', '过桥以后接氮，微调发卡出口并验证后续库存。'],
    [90800, 'Glide', 'evolve', '第二圈在空中松油，落地后重新衔接末弯。'],
    [90792, 'Arc', 'relay', '从首圈落地到跨圈保速，带着真实出口速度续跑次圈。'],
    [90784, 'Spire', 'relay', '联合调整首罐、第二圈跳台前的额外一罐和冲线。'],
    [90776, 'North', 'relay', '把首圈分段组合带进第二圈，连续验收至终点。'],
  ],
  [
    [90760, 'Orbit', 'evolve', '首弯提前起漂，首圈首次进入 46 秒以内，达到 45.992 秒。'],
    [90736, 'Prism', 'relay', '首弯同帧用氮和起漂，分段参考 North 与 Orbit 的动作，保住速度优势。'],
    [90728, 'Quartz', 'evolve', '起步连续五喷，重新安排第一弯的加速覆盖。'],
    [90720, 'Relay', 'relay', '把 v20 的长弯输入前移，重调转向，保留 Quartz 跳台动作。'],
    [90712, 'Ridge', 'relay', '提前接入 v20 上坡动作，重调落地和第二圈后段。'],
    [90704, 'Surge', 'relay', '起步六喷与 v21 的末段衔接，保留两圈收益。'],
    [90696, 'Apex', 'evolve', '调整第一圈发卡和第二圈落地。'],
    [90680, 'Pulse', 'evolve', '重新安排首圈小喷和用氮的先后顺序。'],
    [90672, 'Vector', 'relay', '将 v22 起步与 Pulse 接续，从真实车态继续求解。'],
    [90664, 'Wake', 'relay', '第二圈桥后提速，继续搜索到终点确认收益。'],
    [90648, 'Stride', 'evolve', '延长首圈双加速，结束后接小喷。'],
    [90608, 'Switch', 'evolve', '先连续小喷，再用第一罐氮气。相邻代表成绩一次缩短五帧。'],
    [90600, 'Edge', 'evolve', '把次圈末弯的两次小喷提前。'],
    [90592, 'CUDA v25', 'relay', '在跨圈位置接合 Switch 首圈与 Stride 次圈，用 GPU ChainLock 修复。'],
    [90584, 'Dawn', 'evolve', '首圈重叠小喷，过线后继续喷气。'],
    [90576, 'Summit', 'relay', '首圈坡顶开 EX，重排落地连喷，跨圈参考 CUDA v25。'],
    [90568, 'CUDA v27', 'relay', '组合 Dawn 的上坡和跨圈前段与次圈快段，再锁定接缝。Leaf 与 Breeze 也达到同帧。'],
    [90560, 'Zephyr', 'evolve', '重调首圈末弯六次小喷和跨圈后的用氮时刻。'],
    [90552, 'Cedar', 'relay', '从 Willow 接续，末弯再缩短一帧。'],
    [90536, 'CUDA v30', 'beam', '利用小喷与普通氮气推力差，在 GPU 搜索里重排高推力时段。'],
    [90528, 'Jade', 'relay', '衔接 v30，联合调节跨圈和次圈坡后的两喷、用氮与双加速。'],
    [90520, 'CUDA v31', 'relay', '将较快的首圈前缀接到 Jade 次圈，恢复跨圈出口状态。'],
    [90512, 'CUDA v32', 'relay', '更换 Jade 的起步前缀，接回余下路线。Kite 同帧。'],
    [90504, 'Lumen', 'relay', '沿用 Jade 和 v31 的起步思路，在第二圈发卡前重新接续。'],
  ],
  [
    [90488, 'Maple', 'relay', '以 Jade 起步，按 Lumen 的路线重调后续走线，缩短两帧。'],
    [90480, 'Aspen', 'evolve', '保留 Maple 首漂。原候选差 8 毫米过线，从同一上游重搜最后 262 步。'],
    [90472, 'Briar', 'relay', '用首圈末段按键引导次圈，重新结算第六次微擦与 EX。'],
    [90464, 'Clover', 'compare', '按同位置截面分解距离和速度，沿用 Aspen 分支的起步再续跑。'],
    [90456, 'Elm', 'evolve', '首圈 EX 提前三步，联调跨圈接续。'],
    [90448, 'Fir', 'evolve', '保持起步到次圈前段，把后续两次小喷提前。'],
    [90440, 'Grove', 'evolve', '第二圈把三罐氮气分开使用，重排过桥前后的覆盖。'],
    [90432, 'Hazel', 'relay', '把首圈获得的领先带到第二圈终点，逐段核对车态。'],
    [90424, 'Iris', 'evolve', '推迟三次用氮，重接末弯。'],
    [90416, 'Juniper', 'evolve', '用两次小喷过发卡，保住出口速度。'],
    [90408, 'Kestrel', 'relay', '首圈压到 45.728 秒，继续调整末段 EX。'],
    [90392, 'Lark', 'relay', '继承首圈前 1656 步，从上坡开始重调，两圈各快一帧。'],
    [90376, 'Mistral', 'gate', '扩展前瞻，观察库存相同的候选在收漂后的槽量和侧滑差异。'],
    [90368, 'Nectar', 'evolve', '按出弯顺序排布 EX、小喷、松漂用氮和双加速。'],
    [90360, 'Orchid', 'relay', '参考首圈的喷气时机，带着次圈实际车态修复后段。'],
    [90352, 'Peony', 'evolve', '改发车方向和起漂，再衔接飞坡落地。'],
    [90344, 'Quince', 'evolve', '从首圈连喷段调方向，将小喷和用氮提前。'],
    [90336, 'Rowan', 'relay', '参考 Juniper 的跨圈节奏，重调小喷，飞坡后落主路。'],
    [90328, 'Sage', 'evolve', '联调首圈上坡和跨圈转向，做成对按键对照。'],
    [90320, 'Thyme', 'evolve', '上坡转向配合两罐反向错时，一罐后移，另一罐提前。'],
    [90312, 'Violet', 'compare', '通过两圈同位置对照，定位次圈桥前损失，再重搜该窗口。'],
    [90304, 'Yarrow', 'relay', '第二圈过桥后走内线，向前衔接飞坡。'],
  ],
  [
    [90296, 'Aster', 'relay', '保留 CUDA v47 在桥头积累的优势，重接后程。'],
    [90288, 'Beryl', 'evolve', '首圈小喷推迟一帧，次圈过桥后追回损失。'],
    [90280, 'Cairn', 'relay', '从过桥到终点连续调整，保留桥后领先。'],
    [90272, 'Dune', 'relay', '首圈提前一帧，次圈末坡回主路。'],
    [90264, 'Ember', 'relay', '首圈达到 45.656 秒，次圈飞坡落主路。'],
    [90256, 'Frost', 'evolve', '次圈上坡晚用氮，联调末坡主路落点。'],
    [90248, 'Gale', 'evolve', '第二圈推迟两罐的使用，末坡仍落主路。'],
    [90240, 'CUDA v56', 'verify', '延后入库的路线接到末弯。与同前缀对照只差 0.89 ms，刚好跨过一帧。'],
    [90232, '39d1', 'relay', '重调次圈发卡出口、两跳及末弯。39i2、41g1 和并行 CUDA v60 后续同帧。', 'v59-global'],
    [90224, '44d1', 'relay', '次圈坡前两喷与用氮后移四步，坡后去掉一次重叠喷。再把后两喷、用氮和桥段接续提前一步。', 'v59-slope'],
    [90216, '545e1', 'relay', '借用旧路线的首圈落地左漂，重调换向和上桥前的三喷。逐弯修复两次擦边补气和跨圈连喷，首圈快了 8 ms，第二圈保持 44.576 秒。', 'v61-carry-545e'],
    [90208, '586a1', 'relay', '第二圈在上坡时提早调整车头，两跳都落在灰色主路。再调末弯到冲线的转向，保留两次小喷和最后一罐的时机。首圈 45.640 秒，第二圈缩短到 44.568 秒。', 'v61-descent-586a'],
    [90200, '833i1', 'relay', '首圈第二跳落地后调回正时机，提前接上过线前后的四喷。带两罐跑出 45.632 秒。次圈重调上坡、桥上两次擦边和末弯两喷，守住 44.568 秒。', 'v62-crossline-833i'],
    [90192, '977b1', 'relay', '次圈上桥前借首圈的转向，保留次圈三喷的节奏。下桥后连续四喷各提前 8 毫秒，两次飞坡都落主路。首圈 45.632 秒，次圈缩短到 44.560 秒。', 'v64-relay-977b'],
  ],
];

export const records = series.flatMap((points, phase) => points.map(([ms, name, node, change, filename]) => {
  const native = name.match(/^(CUDA|Metal) (v\d+)$/);
  const file = name === 'WR00' ? nativeDir + '/wr00-1m30s984-stock1636.json'
    : native ? nativeDir + '/record-1636-' + native[1].toLowerCase() + '-' + native[2] + '.json'
      : resultDir + '/' + (filename ?? name.toLowerCase()) + '-' + ms + '.json';
  return { ms, name, node, change, phase, file };
}));

// 同一计时步内的实际终点门插值，只作诊断。禁止并入整帧纪录序列。
const bridgeVariants = [
  { name: '44d1', gate: 90223.9570942, stem: 'slope', change: '上坡与过桥重排' },
  { name: '45y1', gate: 90223.4472122, stem: 'ridge', change: '首圈 EX 提前一步' },
  { name: '47p1', gate: 90223.2733574, stem: 'twin', change: '次圈跨弯转向' },
  { name: '49u1', gate: 90223.2539587, stem: 'apex', change: '保留末段漂移，重接桥后转向' },
  { name: '52z1', gate: 90223.252337, stem: 'tangent', change: '微调冲线前 90 步内的转向' },
  { name: '65i1', gate: 90223.244452, stem: 'windows', change: '复核末弯入库和接喷后继续微调冲线方向' },
  { name: '486d1', gate: 90219.1383755, stem: 'splice', change: '调整末段转向，作为下一次跨圈试跑的对照', version: 'v61' },
];

const carryVariants = [
  { name: '545e1', gate: 90210.7200105, stem: 'carry', change: '首圈 45.640 秒，顺利把领先带过第二圈', version: 'v61' },
  { name: '546j1', gate: 90210.4811006, stem: 'carry', change: '微调末弯到冲线的方向', version: 'v61' },
  { name: '573i1', gate: 90208.6433878, stem: 'pivot', change: '调整第二圈发卡弯出口到坡前的转向', version: 'v61' },
  { name: '582c1', gate: 90208.2054612, stem: 'descent', change: '从坡前调整两跳落点，再接回末弯两喷', version: 'v61' },
];

const descentVariants = [
  { name: '586a1', gate: 90207.8079553, stem: 'descent', change: '两次落地都走主路，保住末弯两喷', version: 'v61' },
  { name: '586b1', gate: 90207.8047547, stem: 'descent', change: '微调冲线前的转向', version: 'v61' },
];

const crosslineVariants = [
  { name: '833i1', gate: 90199.8250751, stem: 'crossline', change: '带两罐过线，次圈保住四喷和两次桥上充能', version: 'v62' },
  { name: '839e1', gate: 90198.6674562, stem: 'crossline', change: '调整最后一次擦边后的 EX 与起跳方向', version: 'v62' },
  { name: '840g1', gate: 90198.5835466, stem: 'crossline', change: '重调末弯两喷和冲线之间的转向', version: 'v62' },
  { name: 'CUDA v63', key: 'cuda63', gate: 90197.828063, stem: 'exit', change: '保留两次小喷的时机，调整第二跳后的出弯和冲线方向', version: 'v63' },
  { name: 'CUDA v64', key: 'cuda64', gate: 90197.7825561, stem: 'arch', change: '保持末弯两喷和最后一罐的时机，微调冲线前约 1.6 秒的方向', version: 'v64' },
  { name: '972f1', gate: 90194.4675753, stem: 'relay', change: '跨圈借转向，桥上的领先保留约 3.31 毫秒到终点', version: 'v64' },
];

export const sameTick = [
  { name: '977b1', gate: 90191.2020164, stem: 'relay', change: '把两次落地时的车轮接地情况也纳入筛选，保住约 6.58 毫秒的过线优势', version: 'v64' },
  { name: '980a1', gate: 90191.1272907, stem: 'relay', change: '从两跳之间微调转向，过线再早约 0.075 毫秒', version: 'v64' },
  { name: '995a1', gate: 90191.1249919, stem: 'tail', change: '在最后一罐后借用 CUDA v65 约 0.032 秒的转向，终点门插值只提前约 0.002 毫秒，两圈仍为 1:30.192', version: 'v65' },
  { name: 'CUDA v66 初版', key: 'cuda66', gate: 90191.0720696, stem: 'mix', change: '两跳之间和冲线前微调转向，开氮和小喷时机不变，终点门插值提前约 0.053 毫秒', version: 'v66' },
  { name: '1022c1', gate: 90191.070581, stem: 'mix', change: '在最后 0.264 秒内借用 1011g1 的七处方向键输入，过门再早约 0.0015 毫秒，两圈仍为 1:30.192', version: 'v66' },
  { name: 'CUDA v66 更新版录像', key: 'published66', gate: 90187.5690703, stem: 'revision', change: '重调两跳前的走线，第二跳仍落在主路，冲线比 1022c1 早约 3.50 毫秒', version: 'v66' },
  { name: 'CUDA v66 更新版按键', key: 'cuda66', gate: 90186.8243184, stem: 'revision', change: '同名更新的原始按键和录像有差异，独立复跑后原始按键过门再早约 0.74 毫秒', version: 'v66' },
  { name: '1035c1', gate: 90186.278538, stem: 'revision', change: '在最后一罐前后换用 1022c1 的 41 处转向，过门提前约 0.55 毫秒', version: 'v66' },
  { name: '1036f1', gate: 90186.1652408, stem: 'revision', change: '微调最后一秒的方向，过门再早约 0.11 毫秒，两圈仍为 1:30.192', version: 'v66' },
  { name: 'CUDA v66（18:15）', key: 'cuda66', gate: 90185.7287319, stem: 'lastbend', change: '原始按键和录像逐步复跑一致，过门比 1036f1 早约 0.44 毫秒', version: 'v66' },
  { name: '1037a1', gate: 90185.7245339, stem: 'lastbend', change: '借用 1036f1 冲线前的七处转向，过门提前约 0.004 毫秒，正式成绩仍为 1:30.192', version: 'v66' },
  { name: '1060t1', gate: 90185.7237300, stem: 'pair', change: '保留末弯两喷和最后一罐的原时机，微调转向。过门插值只早约 0.0008 毫秒，两圈仍为 1:30.192', version: 'v66' },
];

export const gateGroups = new Map([bridgeVariants, carryVariants, descentVariants, crosslineVariants, sameTick].map(group => [group[0].name, group]));
export const gateSource = ({ version = 'v59', stem }) => `${resultDir}/${version}-${stem}-search.json`;
