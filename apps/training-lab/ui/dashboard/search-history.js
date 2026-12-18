// Sorted by verified two-lap full-run times. Only one representative scheme per tick, not determined by file modification time for originality.
// Source see docs/decisions/wr1636-{teacher-reconstruction,sub90-experiments}.md.
export const snapshotDay = '2026.12.16';
export const targetMs = 89880;
export const tickMs = 8;
export const resultDir = 'results/i5gs/teacher-v2/stock-1636-sub90';
const nativeDir = 'results/wr-1636';

export const phases = [
  ['Native Replay and Parallel Search', 'Calibrate physics with WR00. First, find sectors that shorten by one frame, then lock exit states, and reconnect routes segment by segment.'],
  ['From Final Segment to Cross-Lap', 'Search by connecting the jump ramp, bridge section, and the first lap’s final turn. Even fast local exits must connect to the next segment.'],
  ['Reshuffle Consecutive Boosts and Stock', 'From the start consecutive boosts to the first nitro, jointly decide drift and nitro timing. Connect fast segments from different routes.'],
  ['Two-Lap Mutual Borrowing and Local Repair', 'Compare speed and car state at the same location on two laps, transplant reference inputs, then repair seams.'],
  ['Maintain Cross-Turn Lead', 'Acceptance of the second lap’s uphill, bridge crossing, air jump, and finish line together. Differentiate same-frame routes by actual gate passage time.'],
];

// Milliseconds for the entire race, representative scheme, map segment, key action, respectively. The first item in each segment includes stage boundaries.
const series = [
  [
    [90984, 'WR00', 'archive', 'Import 8 ms ordered inputs, KartSim independent replay establishes a two-lap baseline for comparison.'],
    [90976, 'CUDA v2', 'beam', 'Reduce time across the entire track by sector, then use multi-card ChainLock to connect after locking exit car states.'],
    [90968, 'CUDA v3', 'beam', 'Continue shortening sectors, restore subsequent car states segment by segment, then directly optimize the endgame.'],
    [90960, 'Metal v5', 'evolve', 'Shift previously overlapping nitro consumption forward, utilize mini-boost thrust, then refine with Metal segment locking and coordinate descent.'],
    [90952, 'CUDA v6', 'beam', 'Access dual-card CUDA from Metal routes, continue searching with 8 ms input granularity.'],
    [90944, 'CUDA v7', 'beam', 'Dual-card parallel search saves another frame, independently re-verified with native inputs.'],
    [90936, 'CUDA v8', 'beam', 'Continue GPU frame-by-frame breakthroughs; dense inputs require separate verification for export compatibility.'],
    [90928, 'CUDA v9', 'beam', 'Stage benchmark after four consecutive full-frame advancements; subsequent cross-turn gains will be compared against this route.'],
  ],
  [
    [90920, 'CUDA v10', 'relay', 'Connect the first lap’s time advantage to the latter half, repairing subtle car state deviations between two input segments.'],
    [90912, 'Bridge3', 'relay', 'From second lap jump pad to tail corner, adjust landing and finish. CUDA v11 has same frame route.'],
    [90904, 'Carry', 'relay', 'Cross first lap finish, connect v11 second lap input and continuous replay.'],
    [90896, 'Crest', 'relay', 'Continue reordering cross lap actions, maintain two frame advantage over v11.'],
    [90880, 'Taper', 'evolve', 'Compress two frames before bridge on first lap, maintain connectability for subsequent sections.'],
    [90864, 'Mirror', 'relay', 'Apply bridge early speed boost to another lap, two laps faster than Crest by four frames.'],
    [90856, 'Rail', 'evolve', 'Rescan second lap continuous drift and landing. First lap maintain 46.104 seconds.'],
    [90840, 'Rise', 'evolve', 'First lap early mini-boost, second lap still ran 44.752 seconds.'],
    [90832, 'Glow', 'relay', 'Continue from first lap mid-section, verify two frame gain from previous round can be retained to finish.'],
    [90824, 'Peak', 'evolve', 'First corner early mini-boost, adjust landing then continue drift timing.'],
    [90816, 'Zen', 'evolve', 'Optimize second lap continuous mini-boost and final corner together.'],
    [90808, 'Inlet', 'relay', 'After bridge, nitro, fine-tune hairpin exit and verify subsequent stock.'],
    [90800, 'Glide', 'evolve', 'Second lap release throttle in air, reconnect final corner after landing.'],
    [90792, 'Arc', 'relay', 'From first lap landing to cross lap speed maintenance, continue second lap with real exit speed.'],
    [90784, 'Spire', 'relay', 'Jointly adjust first nitro, second lap jump pad pre-nitro, and finish.'],
    [90776, 'North', 'relay', 'Bring first lap split segments into second lap, continuously verify to finish.'],
  ],
  [
    [90760, 'Orbit', 'evolve', 'First corner early drift initiation, first lap first time under 46 seconds, reached 45.992 seconds.'],
    [90736, 'Prism', 'relay', 'First corner same frame nitro and drift initiation, split reference North and Orbit actions, maintain speed advantage.'],
    [90728, 'Quartz', 'evolve', 'Start continuous five boosts, reorder first corner acceleration coverage.'],
    [90720, 'Relay', 'relay', 'Move v20 long corner input forward, reorder steering, retain Quartz jump pad action.'],
    [90712, 'Ridge', 'relay', 'Early connect v20 uphill action, reorder landing and second lap latter half.'],
    [90704, 'Surge', 'relay', 'Start six boosts and v21 latter half connection, retain two lap gain.'],
    [90696, 'Apex', 'evolve', 'Adjust first lap hairpin and second lap landing.'],
    [90680, 'Pulse', 'evolve', 'Reorder first lap mini-boost and nitro sequence.'],
    [90672, 'Vector', 'relay', 'Connect v22 start with Pulse, continue solving from real car state.'],
    [90664, 'Wake', 'relay', 'Second lap bridge early speed boost, continue search to finish to confirm gain.'],
    [90648, 'Stride', 'evolve', 'Extend first lap dual boosts, connect mini-boost after.'],
    [90608, 'Switch', 'evolve', 'First continuous mini-boost, then first nitro. Adjacent means time shortened by five frames per run.'],
    [90600, 'Edge', 'evolve', 'Bring second lap final corner two mini-boosts forward.'],
    [90592, 'CUDA v25', 'relay', 'At cross lap position, connect Switch first lap and Stride second lap, fix with GPU ChainLock.'],
    [90584, 'Dawn', 'evolve', 'First lap overlapping mini-boost, continue boosting after crossing finish line.'],
    [90576, 'Summit', 'relay', 'First lap hilltop EX, reorder landing continuous boost, cross lap reference CUDA v25.'],
    [90568, 'CUDA v27', 'relay', 'Combine Dawn uphill and cross lap front section with second lap fast section, then lock seam. Leaf and Breeze also reached same frame.'],
    [90560, 'Zephyr', 'evolve', 'Reorder first lap final corner six mini-boosts and nitro timing after cross lap.'],
    [90552, 'Cedar', 'relay', 'Continue from Willow, shorten final corner by one frame.'],
    [90536, 'CUDA v30', 'beam', 'Utilize mini-boost and normal nitro thrust difference, reorder high thrust periods in GPU search.'],
    [90528, 'Jade', 'relay', 'Connect v30, jointly adjust cross lap and second lap post-uphill two boosts, nitro, and dual boosts.'],
    [90520, 'CUDA v31', 'relay', 'Connect faster first lap prefix to Jade second lap, restore cross lap exit state.'],
    [90512, 'CUDA v32', 'relay', 'Replace Jade start prefix, reconnect remaining route. Kite same frame.'],
    [90504, 'Lumen', 'relay', 'Continue Jade and v31 start idea, reconnect before second lap hairpin.'],
  ],
  [
    [90488, 'Maple', 'relay', 'Start with Jade, reorder subsequent line according to Lumen’s route, shorten by two frames.'],
    [90480, 'Aspen', 'evolve', 'Retain Maple first drift. Original candidate missed finish by 8mm, rescan last 262 steps from same upstream.'],
    [90472, 'Briar', 'relay', 'Use first lap latter half button inputs to guide second lap, re-calculate sixth micro-collision and EX.'],
    [90464, 'Clover', 'compare', 'Decompose distance and speed by same position cross-section, continue running with Aspen branch start.'],
    [90456, 'Elm', 'evolve', 'First lap EX three steps early, jointly adjust cross lap connection.'],
    [90448, 'Fir', 'evolve', 'Maintain start to second lap front section, bring subsequent two mini-boosts forward.'],
    [90440, 'Grove', 'evolve', 'Use three nitros separately on lap 2, reordering coverage before and after the bridge.'],
    [90432, 'Hazel', 'relay', 'Carry lap 1 lead to lap 2 finish, checking car state segment by segment.'],
    [90424, 'Iris', 'evolve', 'Delay nitro use three times, reconnecting the final turn.'],
    [90416, 'Juniper', 'evolve', 'Use two mini-boosts through the hairpin, preserving exit speed.'],
    [90408, 'Kestrel', 'relay', 'Lap 1 at 45.728s, continue adjusting the final EX segment.'],
    [90392, 'Lark', 'relay', 'Inherit first 1656 steps of lap 1, readjust from uphill, one frame faster each lap.'],
    [90376, 'Mistral', 'gate', 'Expand foresight, observe candidate stock with same inventory for slotting and side slip differences after drift release.'],
    [90368, 'Nectar', 'evolve', 'Arrange EX, mini-boost, drift release nitro, and double boosts by exit order.'],
    [90360, 'Orchid', 'relay', 'Reference lap 1 boost timing, repair final segment with actual car state of next lap.'],
    [90352, 'Peony', 'evolve', 'Change start direction and drift initiation, then connect jump landing.'],
    [90344, 'Quince', 'evolve', 'Adjust direction from lap 1 consecutive boost segment, advance mini-boost and nitro use.'],
    [90336, 'Rowan', 'relay', 'Reference Juniper’s cross-lap rhythm, readjust mini-boost, land on main road after jump.'],
    [90328, 'Sage', 'evolve', 'Coordinate lap 1 uphill and cross-lap steering, create button mapping.'],
    [90320, 'Thyme', 'evolve', 'Uphill steering paired with two nitros offset, one shifted back, the other advanced.'],
    [90312, 'Violet', 'compare', 'Locate next lap bridge front loss by comparing two laps at same position, then re-search that window.'],
    [90304, 'Yarrow', 'relay', 'On lap 2, take inside line after bridge, connect jump forward.'],
  ],
  [
    [90296, 'Aster', 'relay', 'Retain advantage accumulated by CUDA v47 at bridge head, reconnect latter half.'],
    [90288, 'Beryl', 'evolve', 'Lap 1 mini-boost delayed one frame, recover loss after bridge on lap 2.'],
    [90280, 'Cairn', 'relay', 'Continuous adjustment from bridge to finish, retain post-bridge lead.'],
    [90272, 'Dune', 'relay', 'Lap 1 advanced one frame, return to main road on final slope of lap 2.'],
    [90264, 'Ember', 'relay', 'Lap 1 at 45.656s, lap 2 land on main road after jump.'],
    [90256, 'Frost', 'evolve', 'Lap 2 nitro delayed on uphill, coordinate final slope main road landing.'],
    [90248, 'Gale', 'evolve', 'Lap 2 nitro use delayed by two, still land on main road on final slope.'],
    [90240, 'CUDA v56', 'verify', 'Route entering pit late connects to final turn. Only 0.89 ms difference from same prefix, just crossing one frame.'],
    [90232, '39d1', 'relay', 'Readjust hairpin exit, two jumps, and final turn on lap 2. 39i2, 41g1, and parallel CUDA v60 subsequent frames are the same.', 'v59-global'],
    [90224, '44d1', 'relay', 'Lap 2 pre-slope two boosts and nitro shifted back four steps, remove one overlapping boost after slope. Then advance last two boosts, nitro, and bridge segment connection by one step.', 'v59-slope'],
    [90216, '545e1', 'relay', 'Borrow lap 1 landing left drift from old route, readjust steering and three boosts before bridge. Repair two grazes and cross-lap consecutive boosts turn by turn, lap 1 faster by 8 ms, lap 2 maintained at 44.576s.', 'v61-carry-545e'],
    [90208, '586a1', 'relay', 'On lap 2, adjust car head early on uphill, both jumps land on gray main road. Then adjust final turn to finish steering, retain two mini-boosts and last nitro timing. Lap 1 45.640s, lap 2 shortened to 44.568s.', 'v61-descent-586a'],
    [90200, '833i1', 'relay', 'Lap 1 second jump landing adjust timing back to normal, advance four boosts before crossing line. Ran 45.632s with two nitros. Lap 2 readjust uphill, two grazes on bridge, and final turn two boosts, hold 44.568s.', 'v62-crossline-833i'],
    [90192, '977b1', 'relay', 'Lap 2 before bridge borrow lap 1 steering, retain lap 2 three boost rhythm. After bridge four consecutive boosts each advanced 8ms, both jumps land on main road. Lap 1 45.632s, lap 2 shortened to 44.560s.', 'v64-relay-977b'],
  ],
];

export const records = series.flatMap((points, phase) => points.map(([ms, name, node, change, filename]) => {
  const native = name.match(/^(CUDA|Metal) (v\d+)$/);
  const file = name === 'WR00' ? nativeDir + '/wr00-1m30s984-stock1636.json'
    : native ? nativeDir + '/record-1636-' + native[1].toLowerCase() + '-' + native[2] + '.json'
      : resultDir + '/' + (filename ?? name.toLowerCase()) + '-' + ms + '.json';
  return { ms, name, node, change, phase, file };
}));

// Actual finish gate interpolation within the same timing step, for diagnostics only. Do not incorporate into the full frame record sequence.
const bridgeVariants = [
  { name: '44d1', gate: 90223.9570942, stem: 'slope', change: 'Uphill and bridge reordering' },
  { name: '45y1', gate: 90223.4472122, stem: 'ridge', change: 'Lap 1 EX advanced one step' },
  { name: '47p1', gate: 90223.2733574, stem: 'twin', change: 'Lap 2 cross-turn steering' },
  { name: '49u1', gate: 90223.2539587, stem: 'apex', change: 'Retain final segment drift, reconnect post-bridge steering' },
  { name: '52z1', gate: 90223.252337, stem: 'tangent', change: 'Fine-tune steering within 90 frames before finish' },
  { name: '65i1', gate: 90223.244452, stem: 'windows', change: 'Recheck final turn entry into pit and continue fine-tuning finish direction after boost connection' },
  { name: '486d1', gate: 90219.1383755, stem: 'splice', change: 'Adjust final segment steering, as reference for next cross-lap trial run', version: 'v61' },
];

const carryVariants = [
  { name: '545e1', gate: 90210.7200105, stem: 'carry', change: 'Lap 1 45.640s, successfully carried lead into lap 2', version: 'v61' },
  { name: '546j1', gate: 90210.4811006, stem: 'carry', change: 'Fine-tune final turn to finish direction', version: 'v61' },
  { name: '573i1', gate: 90208.6433878, stem: 'pivot', change: 'Adjust lap 2 hairpin exit to pre-slope steering', version: 'v61' },
  { name: '582c1', gate: 90208.2054612, stem: 'descent', change: 'Adjust two jump landings from pre-slope, then reconnect final turn two boosts', version: 'v61' },
];

const descentVariants = [
  { name: '586a1', gate: 90207.8079553, stem: 'descent', change: 'Both landings on main road, preserve final turn two boosts', version: 'v61' },
  { name: '586b1', gate: 90207.8047547, stem: 'descent', change: 'Fine-tune steering before finish', version: 'v61' },
];

const crosslineVariants = [
  { name: '833i1', gate: 90199.8250751, stem: 'crossline', change: 'Pass line with two nitros, maintain four boosts and two bridge charges next lap', version: 'v62' },
  { name: '839e1', gate: 90198.6674562, stem: 'crossline', change: 'Adjust EX and jump direction after last wall tap', version: 'v62' },
  { name: '840g1', gate: 90198.5835466, stem: 'crossline', change: 'Readjust final turn two boosts and steering before finish line', version: 'v62' },
  { name: 'CUDA v63', key: 'cuda63', gate: 90197.828063, stem: 'exit', change: 'Retain two mini-boost timings, adjust exit steering and finish direction after second jump', version: 'v63' },
  { name: 'CUDA v64', key: 'cuda64', gate: 90197.7825561, stem: 'arch', change: 'Keep final turn two boosts and last nitro timing, fine-tune direction approx. 1.6s before finish', version: 'v64' },
  { name: '972f1', gate: 90194.4675753, stem: 'relay', change: 'Cross-lap steering assist, maintain lead on bridge approx. 3.31ms to finish', version: 'v64' },
];

export const sameTick = [
  { name: '977b1', gate: 90191.2020164, stem: 'relay', change: 'Include wheel contact on two landings in filtering, maintain approx. 6.58ms finish advantage', version: 'v64' },
  { name: '980a1', gate: 90191.1272907, stem: 'relay', change: 'Fine-tune steering between two jumps, finish approx. 0.075ms earlier', version: 'v64' },
  { name: '995a1', gate: 90191.1249919, stem: 'tail', change: 'Assist steering with CUDA v65 for approx. 0.032s after last nitro, finish gate interpolation only approx. 0.002ms earlier, two laps still 1:30.192', version: 'v65' },
  { name: 'CUDA v66 initial version', key: 'cuda66', gate: 90191.0720696, stem: 'mix', change: 'Fine-tune steering between two jumps and before finish, nitro and mini-boost timings unchanged, finish gate interpolation approx. 0.053ms earlier', version: 'v66' },
  { name: '1022c1', gate: 90191.070581, stem: 'mix', change: 'Assist with 1011g1 seven steering inputs in last 0.264s, pass gate approx. 0.0015ms earlier, two laps still 1:30.192', version: 'v66' },
  { name: 'CUDA v66 update replay', key: 'published66', gate: 90187.5690703, stem: 'revision', change: 'Readjust line before two jumps, second jump still lands on main road, finish approx. 3.50ms earlier than 1022c1', version: 'v66' },
  { name: 'CUDA v66 update inputs', key: 'cuda66', gate: 90186.8243184, stem: 'revision', change: 'Original inputs and replay of same update differ, independent replay shows original inputs pass gate approx. 0.74ms earlier', version: 'v66' },
  { name: '1035c1', gate: 90186.278538, stem: 'revision', change: 'Switch to 1022c1’s 41 steering inputs around last nitro, pass gate approx. 0.55ms earlier', version: 'v66' },
  { name: '1036f1', gate: 90186.1652408, stem: 'revision', change: 'Fine-tune direction in last second, pass gate approx. 0.11ms earlier, two laps still 1:30.192', version: 'v66' },
  { name: 'CUDA v66 (18:15)', key: 'cuda66', gate: 90185.7287319, stem: 'lastbend', change: 'Original inputs and replay gradually match, pass gate approx. 0.44ms earlier than 1036f1', version: 'v66' },
  { name: '1037a1', gate: 90185.7245339, stem: 'lastbend', change: 'Assist with 1036f1 seven steering inputs before finish, pass gate approx. 0.004ms earlier, official time still 1:30.192', version: 'v66' },
  { name: '1060t1', gate: 90185.7237300, stem: 'pair', change: 'Retain final turn two boosts and last nitro original timing, fine-tune steering. Pass gate interpolation only approx. 0.0008ms earlier, two laps still 1:30.192', version: 'v66' },
];

export const gateGroups = new Map([bridgeVariants, carryVariants, descentVariants, crosslineVariants, sameTick].map(group => [group[0].name, group]));
export const gateSource = ({ version = 'v59', stem }) => `${resultDir}/${version}-${stem}-search.json`;
