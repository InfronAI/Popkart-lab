// One source per entry lets the reader trace a technique back to its implementation or audit.
const highway = 'experiments/highway/';
const command = name => highway + 'search/' + name + '.mjs';
const native = name => highway + 'native/' + name;
const train = name => 'experiments/training/' + name + '.mjs';
const lab = name => 'apps/training-lab/src/' + name + '.mjs';
const decisions = name => 'docs/decisions/' + name + '.md';
const experiments = decisions('wr1636-sub90-experiments');
const plan = decisions('wr1636-sub90-plan');

export const stages = ['Data Input', 'Candidate Generation', 'Joint Optimization', 'Verification and Feedback'];
export const nodes = {
  archive: {
    title: 'Historical Trajectory Library', label: '1636 · 8 ms Input', icon: 'archive',
    intro: '1636 starts from WR native input. Each round can borrow fast segments from multiple routes in the library. After finishing and re-verification, add to the library. Only borrow input; car state runs continuously from the start.',
    output: 'Input Seed, Borrowable Fast Segments, and Benchmark Cross-sections',
    methods: [
      ['Player Replay Sync', 'Replay 11 sets of external inputs with their respective cars and native step lengths, checking speed, route, and nitro stock at the same track position.', highway + 'diagnostics/compare-highway-rivals.mjs'],
      ['Native Edge Restoration', 'Preserve the order of press and release within the same step, recreating the 1636 Golden Teacher.', command('build-wr1636-teachers')],
      ['Multi-Donor Segment Selection', 'Align speed, lateral position, and stock of WR00 with WR01–10, selecting connectable inputs.', command('splice-1636-record')],
      ['Lap Cross and Input Transplant', 'Swap inputs for designated corner segments between the first and second laps, re-running at the actual entry point.', highway + 'tuning/combinations/cross-highway-lap-inputs.mjs'],
      ['Historical Route Backfill', 'Save verified full lap inputs as the parent solution for the next round, while retaining parallel branches.', experiments],
    ],
  },
  beam: {
    title: 'Parallel Beam Search', label: 'CPU · Metal · CUDA', icon: 'branch',
    intro: 'Retain multiple candidate routes simultaneously, reordering at the next gate. Allow branches with different trajectories, stocks, and EX states to continue.',
    output: 'Multiple Continuable Prefixes and Segment Exits',
    methods: [
      ['From Zero-Width Beams and Fine Beams', 'Generate actions in blocks from the start, or perform fine-grained beam search along existing routes.', command('scratch-beam-1636')],
      ['Reference Trajectory Refinement', 'Starting from historical teachers, expand and filter changes within local action blocks, then compare full laps.', command('beam-wr1636-record')],
      ['Macro Actions and MAP-Elites', 'Bin by nitro stock, EX, and lateral offset at straight gates, retaining winners from various routes.', command('macro-beam-1636')],
      ['Site-Synchronous Dynamic Programming DP', 'Compare multiple routes at the same progress gate, extending backward using donor inputs and local increments.', native('station_beam1636.cpp')],
      ['Mixed Step Length Search', 'Combine 8 / 16 ms actions first, then revert to 8 ms native input for gradual refinement.', native('solve1636.cpp')],
      ['Metal Multi-Path Evolution', 'GPU parallel comparison and transplant of segments, constraining position, speed, and resources in stages.', native('metal_evo1636.mm')],
      ['CUDA Beam Search and Pareto Retention', 'Protect well-resourced candidates using bucketing and EX gating, reducing premature elimination by instantaneous lead.', native('cuda/cuda_beam1636.cu')],
      ['Shaver frame reduction per sector', 'Attempt to shorten one frame per sector, then check if exit state can be restored.', native('cuda/cuda_shaver1636.cu')],
      ['Long lookahead and collision guidance fix', 'One group preserves clean finishes, another returns to before the first collision for directional modification, then expands search window towards the start.', native('cuda/cuda_horizon1636.cu')],
    ],
  },
  relay: {
    title: 'Continuous search across turns', label: 'Rolling lookahead · Continuation fix', icon: 'route', status: 'Current',
    intro: '1636 Generate new runs using in-library inputs, no need to read original replays each round. For example, Maple uses Jade’s start, references Lumen for post-adjustment, and is two frames faster.',
    output: 'Complete input sequence playable independently',
    methods: [
      ['Rolling window and chained ES', 'Preserve real car states from the front section using overlapping windows, submitting only validated portions each time.', command('chain-es-1636')],
      ['Free line and reference line multi-beam relay', 'Simultaneously preserve branches deviating from reference, approaching reference, and sticking close to the parent solution.', command('beam-es-1636')],
      ['ChainLock split lock', 'Reduce exit difference per segment, fixing discontinuity in direction, slide, and speed during splicing.', native('cuda/cuda_chainlock1636.cu')],
      ['Continuous mini-boost window fix', 'Backtrack from missed boost before 55p1, restore four actual mini-boosts at 61l1: 6564, 6625, 6687, 6749. Continue running two laps from 63l1, matching 1:30.224.', experiments],
      ['Compare cross-lap gains at the same position', '545e1 Readjust the first lap’s three-boosts before the bridge from the old route. Compare lead time, lateral deviation, and car speed at the same positions, checking the next mini-boost and nitro stock turn by turn. First lap faster by 8 ms, maintained lead in the second lap.', experiments],
      ['Carry two-jump advantage to the finish', '586b1 Adjust direction from the second lap uphill, landing both jumps on the main road. After rejoining the last turn’s two boosts, cross the finish line approximately 0.84 ms earlier than 573i1, just crossing an 8 ms timing mark.', experiments],
      ['Four-boost early, cross finish with two cans', '833i1 Adjust the recovery timing after the second jump landing in the first lap, advancing each of the four mini-boosts within three seconds before and after crossing the finish line by 8 ms. After running the second lap uphill and two charges on the bridge, the lead was carried to the finish.', experiments],
      ['Check drift and next boost simultaneously', 'Similar car head direction, next drift may also start late. 840g1 checks turn by turn if another drift can start, when a boost can occur, and if nitro remains after boosting. Confirmed 1:30.200 with two laps of continuous replay.', experiments],
      ['Segment swap last turn inputs', 'Cut the last section of 840g1 and CUDA v63 into five pieces, testing 64 combinations with two different front sections. Only changed exit direction, crossing the line approximately 0.44 ms earlier. Connecting subsequent steering could be about 0.76 ms earlier, total race time still 1:30.200.', experiments],
      ['Track lead on the bridge', 'From the bridge to the downhill in the second lap, delay each of the three nitro activations by 0.168 seconds, coordinating with steering adjustments. 937o1 led by approximately 3.07 ms at the bridge end, with only 0.46 ms remaining after the downhill right turn. Fell behind after the first jump landing, ultimately matching 1:30.200.', experiments],
      ['Last turn steering and nitro activation cross-comparison', 'Both boosts advanced by 0.064 seconds, then fixed steering to compare the last nitro. The first steering set ran 1:30.312 with early nitro, hitting the wall with original timing. The second steering set improved from 1:30.328 to 1:30.320, only 0.008 seconds faster. Neither set caught the record.', experiments],
      ['Cross-lap steering borrow, preserve three boosts', 'The entire section before the bridge copied first lap inputs, with 17 out of 18 runs missing the first boost. 977b1 preserved the second lap’s three mini-boosts and nitro rhythm, borrowing first lap steering before the third boost. Led by approximately 12.4 ms at the bridge end, finishing two laps in 1:30.192.', experiments],
      ['Filter landing spots using grounded wheels', 'Besides checking landing spots, compare which wheels hit the road upon landing. For 977b1’s first jump, three wheels touched first; for the second, one. After the second landing, it was still ahead by about 7.4 ms. Must reach the finish to confirm if faster.', experiments],
      ['Test drift release and 4-boost timing separately.', 'Using 980a1’s steering, tested 1,652 timing combinations. Including original run, 50 combinations maintained 4-boost and nitro, with only 8 combinations using the same subsequent inputs finishing, all tied record.', experiments],
      ['Adjust drift release and steering together.', 'Releasing drift 16 ms earlier after the 4th boost, with adjusted steering, allowed 991b1 to tie 1:30.192. Another line was briefly faster by about 3.9 ms, but to hit the last charge required a line change; the fastest finished at 1:30.232.', experiments],
      ['Replace steering segment by segment before the finish.', 'CUDA v65 ran 1:30.200. Aligning the last nitro, sequentially replaced its directional inputs within 1.36 seconds before 980a1’s finish. Among 14,535 replacements, 995a1 crossed the line only about 0.002 ms earlier, still at 1:30.192.', experiments],
      ['Adjust the three nitro activations on the bridge separately.', 'First, fix the initial nitro at the bridge start. Advancing the bridge end nitro by 0.16s, or advancing the second and third nitros by 0.08s each, with adjusted steering, all resulted in 1:30.200. The line with the second nitro delayed by 0.008s missed the last charge and lightly scraped, finishing at 1:30.256.', experiments],
      ['Compare gains and losses before and after EX refill.', 'Before the uphill on the first lap, lightly scrape the right turn to build one more EX. One line was 15 km/h faster between two boosts, but arrived at the same spot about 43 ms later. Lines that could activate EX again on the uphill were still about 52 ms slower after the slope.', experiments],
      ['Cross-test directional inputs for the two jumps and the finish.', 'Combined the 12 differences between the initial CUDA v66 and the end of 980a1 in pairs; 4,096 combinations failed to pass the gate earlier. Borrowing the end steering from two lines in the bridge segment test, 1022c1 passed the gate about 0.0015 ms earlier, with the official time still 1:30.192.', experiments],
      ['Find repeating lines based on car state after 4-boost.', 'On the second lap’s first turn, only adjusted the timing of the four mini-boosts. Among 44,902 combinations, 768 maintained 4-boost, two nitros, and dual acceleration. The 48 combinations that could be completed with original steering all tied the record, and the 26 car states checked after dual acceleration were identical.', experiments],
      ['Connect first turn steering and 4-boost to after the slope.', 'Adjusted entry direction and drift initiation together. Lines exiting the turn with two nitros were briefly faster by about 2.2 ms. Activating EX on the uphill then two boosts, the fastest of six lines was still about 0.12 ms slower.', experiments],
      ['Align the landing spots of the two jumps and the final turn steering.', 'CUDA v66 updated version still landed on the main road on the second jump, with the lateral landing spot shifted about 75 cm. Borrowing steering before and after the last nitro from 1022c1, then fine-tuning the finish direction. 1036f1 passed the gate about 4.91 ms earlier than 1022c1, but had not yet crossed the next timing point.', experiments],
      ['Re-check finish direction with the same landing spot.', 'Intersect-tested the CUDA v66 at 18:15 with three old lines, only changing direction after the first boost in the final turn. Among 32,257 combinations, 1037a1 passed the gate earliest, only about 0.004 ms earlier than this v66.', experiments],
      ['Pair the first nitro and first boost after crossing the finish line.', 'On the second lap, the first nitro was advanced by 0.024s, and the first boost by 0.08s. After the first turn, it led by 2 ms, but fell behind by 4.77 ms after the uphill. Only advancing nitro activation could potentially turn the first boost into misuse of the second nitro.', experiments],
      ['Check the next boost during drift release.', 'One line exited the turn 1.45 ms faster but failed to build the next boost. Remedying it at the next turn resulted in a delay of about 62 ms. Changing to check if the next boost could be used on time during drift release maintained car speed.', experiments],
      ['Check if waiting slightly less in the final turn is faster.', 'With fixed steering, tested 53,360 combinations of two boost and nitro timings, with 38 lines completed. After re-adjusting steering, advancing both two boosts and nitro by 0.024s resulted in a finish 3.37 ms slower.', experiments],
      ['Catch up from ramp landing to last air refill', 'Tested 45,600 acceleration timings before air ramps. After re-tuning steering, 1064f1 was ~1.47ms faster before the final turn, but nitro refill was ~0.61s later. After adjusting drift release and second boost, 1069a1 ran 1:30.208, still 16ms slow.', experiments],
      ['Cross-lap transplant and re-connection', 'Translate keys only, re-run junction with actual exit. Vehicle state of borrowed routes is not copied.', command('splice-rejoin-1636')],
      ['CUDA donor bridging Teleport', 'Search keys to donor entrance, transplant segment, check edge and rear state step-by-step.', native('cuda/cuda_teleport1636.cu')],
      ['Chain break repair and rollback', 'On hard collision, boost break, or insufficient stock, resume from earlier input window.', command('repair-chain-1636')],
      ['Grouped acceleration timing movement', 'Synchronize mini-boost, nitro, dual boost, and EX relative time differences, score by actual trigger time.', experiments],
      ['Turn center and boost coverage comparison', 'From the same start, change turn center targets for a group. One group fixes boost, another follows mini-boost, uses nitro and dual boost. Compare lap times after the bridge.', experiments],
      ['Retain key drift sections', 'End drift early at 49m and 49n. Retain steering from line 10319 to 10393 from 49s to 49u, adjust surrounding keys and check 6th charge micro-scrape.', experiments],
      ['Final turn entry pairing test', '16 identical entries run two scoring methods. Routes prioritizing progress lead at section 10092, but trail a group prioritizing exit vehicle state at section 10313.', experiments],
      ['Reverse check final section from finish line', 'Expand window backward from finish, optimize using full completion time.', command('window-finish-1636')],
    ],
  },
  verify: {
    title: 'Dual lap re-verification', label: 'KartSim · Archive re-injection', icon: 'check',
    intro: 'Re-run twice independently from standard start. Record full step time, hard collisions, charge micro-scrapes, and resets. Store with keys and replays.',
    output: 'Re-verification summary, JSON, BIN, KSV, and replay',
    methods: [
      ['Frame-by-frame cross-engine verification', 'Compare position, speed, nitro bar, and 26 other items between C++ and KartSim. Re-verify after restoring input.', experiments],
      ['Independent dual re-runs', 'Verify two lap completions, finish position difference, and collision classification. Full step timing determines record.', native('verify-and-save-1636.mjs')],
      ['Export and ordered key round trip', 'Check edge capacity at each step and key semantics before and after compression, export compatibility in a single column.', lab('kartweb-export')],
    ],
  },
  compare: {
    title: 'Same section comparison', label: 'Distance · Speed · Stock', icon: 'plot',
    intro: 'Compare two laps and historical fast sections at the same position. Separate detours, speed loss, and stock differences. Fastest split values cannot be summed directly.',
    output: 'Most valuable windows and entry conditions for re-search',
    methods: [
      ['Same position interpolation and time decomposition', 'Draw a perpendicular line based on reference car’s speed direction, compare actual path length and horizontal speed.', highway + 'diagnostics/compare-wr1636-sectors.mjs'],
      ['Historical split dynamic programming', 'Gradually tighten vehicle state constraints for adjacent exits, estimate remaining transferable space from existing samples.', experiments],
      ['Start, drift, and collision telemetry', 'Distinguish sideslip, drift release, and wall charge, check speed, meter bar, and actual keys.', 'experiments/evaluation/analyze-exceed-collisions.mjs'],
      ['Corner and surface specific comparison', 'Compare grip, drift, bridge, ramp top, and landing. Final ramp left step run retained as negative result.', highway + 'diagnostics/compare-highway-techniques.mjs'],
    ],
  },
  evolve: {
    title: 'Evolution and local search', label: 'ES · LNS · Enumeration', icon: 'tune',
    intro: 'Change search scale from full line to single edge, step-by-step. Use simulator to check if each modification preserves subsequent boost and steering.',
    output: 'Alternate turn centers, event arrangement, and local modifications',
    methods: [
      ['Rule parameter evolution', 'Generate candidates using split rules, prediction, and control parameters early on, compare full segment performance.', command('evolve-highway')],
      ['Action bias random search', 'First, filter action biases with single start, then re-test and independently verify qualifying strategies with multiple starts.', train('refine-actions')],
      ['Route Search', 'Gradually change reference constraints between 1449 routes to find different paths that connect.', command('homotopy-1449-record')],
      ['Grid Scan and Pairwise Enumeration', 'System changes drift initiation, release drift, counter-steer, nitro, or EX trigger timing.', command('sweep-highway-sectors')],
      ['Full Run Evolutionary Strategy Direct ES', 'Change a set of actions, directly compare real run results of two consecutive laps.', command('direct-es-1636')],
      ['Suffix Evolutionary Strategy Suffix ES', 'Fix prefix, test if multiple mutations in the latter half can reduce finish time.', command('suffix-es-1636')],
      ['Segmented Evolution and Auto-Stitching', 'Simultaneously optimize arrival time and exit error, then stitch passed segments back to the latter half.', command('segment-es-1636')],
      ['Island Large Neighborhood Search LNS', 'Start from multiple candidate sets, jointly mutate across windows, then cascade repair infeasible latter halves.', native('full_lns1636.cpp')],
      ['Coordinate Descent and Dipole Adjustment', 'Scan single edges, pairwise time shifts, and opposite direction pulses to reduce subsequent directional drifts.', native('coord1636.cpp')],
      ['Pair Steering by Vehicle State Change', 'First test single turns, estimate vehicle state after superimposing two changes, then filter by real run. 5784 pairs per group, 964 pairs selected by estimated value pass connection conditions, 24 pairs selected randomly. Neither group led at section 10523.', experiments],
      ['Soft Constraints and Direct Finish Optimization', 'Temporarily keep candidates with fast speed but collisions, then only accept complete results without hard crashes after targeted repair.', command('tunnel-opt-1636')],
      ['Bridge Section and Jump Ramp Special Tuning', 'Adjust wall proximity, bridge crossing steering, jump top drift, and post-landing connection.', highway + 'tuning/bridge-and-slope/tune-highway-bridge-slope.mjs'],
    ],
  },
  coverage: {
    title: 'Five Consecutive Boosts After First Lap Uphill', label: 'Uphill · Drift Finish · Refill', icon: 'target', status: 'Next step',
    intro: 'Both laps have five mini-boosts here, the first lap’s EX is shorter. First, use the existing charge route, check how drifts are finished on each lap to straighten the car and refill before the next boost.',
    output: 'Five Boost Trigger Timing, Refill Order, Bridge Speed, and Lap Times',
    methods: [
      ['Use Second Lap Drift Finish Rhythm to Test First Lap Five Boosts', 'First lap starts from standstill, uses own nitro and EX. Only borrow second lap’s drift finish, counter-steer, and straighten rhythm. After each boost, check if the next boost can be triggered in time.', plan],
      ['Compare Two Refills and Bridge Speed', 'Test original rhythm and borrowed rhythm separately, compare post-ramp refill, next refill after nitro, and car speed and direction when crossing the bridge. Continuously run candidates that still lead to the finish line for two laps.', plan],
    ],
  },
  gate: {
    title: 'Exit Filtering', label: 'Resource Gate · Continuous Run', icon: 'gate',
    intro: 'Check required stock for the next turn, exit direction, and slip. Eliminate candidates that only lead in a single section, have downstream boost interruptions, or hit walls.',
    output: 'Native Prefix That Can Continue Through Next Turn',
    methods: [
      ['Set Thresholds by Vehicle State and Stock', 'Simultaneously check lateral offset, lateral velocity, direction, available nitro, and charge status.', highway + 'tuning/combinations/gate-highway-sector-block.mjs'],
      ['Key Event Alignment', 'Identify mini-boost misfires into nitro and dual-tank mismatch by actual trigger timing, not just button press.', experiments],
      ['Share Latter Half for Same Vehicle State', 'Merge only if simulator state and remaining inputs are byte-for-byte identical. 59 boost combinations can share one latter half trial run from step 7872.', experiments],
      ['Extend Lookahead and Compare Against Budget', 'Fix parent input, seed, and budget, track if advantage persists through multiple turns and reaches the finish.', experiments],
    ],
  },
  demo: {
    title: 'Recording and Demonstration', label: '1587 · KSV Turn-by-Turn Comparison', icon: 'film', method: 'imitation',
    intro: 'When extracting teacher for 1587, compare line, slip, and boost with i5gs original recording for each turn. Button inputs from 1636 post-time trial verification can also become new demonstrations, directly used for training.',
    output: 'Demonstration with Position, Slip, and Acceleration Events',
    methods: [
      ['KSV Turn-by-Turn Analysis', 'Extract position, direction, speed, slip, drift, and acceleration timing.', highway + 'core/i5gs-demonstration.mjs'],
      ['Physics Calibration', 'Compare stock 3955.56, pet800 4755.56, and diagnostic fit 5340. Fit parameters do not enter main baseline.', decisions('i5gs-physics-and-mechanics')],
      ['Lookahead and reference steering', 'Query forward trajectory by track progress, estimate cornering and reference deviation.', highway + 'tuning/tune-i5gs-preview.mjs'],
    ],
  },
  inverse: {
    title: 'Per-corner teacher rollout', label: '16 ms · Prefix relay', icon: 'keys', method: 'evolution',
    intro: 'Deduce native inputs of 1587 from recording. Reuse previous prefixes for adjacent corners, inheriting speed, drift, boost, and stock.',
    output: 'Native teacher verified frame-by-frame',
    methods: [
      ['Multi-pool physics guided beam search', 'Retain five prefix categories: charge, top speed, reference alignment, behavior difference, and total score.', command('reconstruct-i5gs-teacher')],
      ['Prefix reuse and run refinement', 'Continue from previous corner’s actual exit, move boundaries of continuous input segments, retain overlapping inputs.', highway + 'core/i5gs-teacher-solver.mjs'],
      ['Per-corner evolution and replay loop', 'Lock weak sections from per-corner evaluation, iteratively generate candidates and acceptance results.', command('cycle-i5gs-reviewed')],
      ['Zero-error full lap review', 'Independent replay, check correlation of position, drift, slide direction, and boost alignment.', highway + 'diagnostics/audit-i5gs-teacher.mjs'],
    ],
  },
  learn: {
    title: 'Closed-loop policy training', label: 'BC · DAgger · PPO', icon: 'net', method: 'imitation',
    intro: 'Distill input teacher into a network based on real-time vehicle state. Early reinforcement learning and contrastive learning retained as historical routes.',
    output: 'Closed-loop policy and deviation samples needing correction',
    methods: [
      ['Supervised fine-tuning SFT and contrastive learning', 'Early fit actions from recordings, continue updating after comparing per-corner advantages.', train('fit-i5gs')],
      ['Behavior cloning BC and Fourier encoding', 'Fit inputs using track spatial features and action memory, increase weight for switching and short pulse samples.', train('train-i5gs-neural-teacher')],
      ['Clean Tube-DAgger', 'Collect samples where closed-loop deviation still allows safe cornering, have teacher re-label and retrain.', train('train-wr1636-neural-teacher')],
      ['PPO reinforcement learning', 'Workbench early training with policy sampling, advantage estimation, and clipping updates. Compared with two-lap input timing.', lab('policy')],
      ['Anchored training and correction', 'Retain existing policy as anchor, supplement recovery samples in deviated vehicle states.', train('anchored-training')],
      ['Cross-track transfer and distillation', 'Transfer existing models, then distill and independently evaluate with multi-track samples.', train('distill-tracks')],
    ],
  },
  test: {
    title: 'Closed-loop generalization acceptance', label: 'Perturbation · Holdout', icon: 'shield', method: 'recovery',
    intro: 'Separate fixed start reproduction and unknown start generalization. 1636’s neural teacher reproduced 1:31.296, the two lap records in the figure are from native inputs.',
    output: 'Model, independent pass rate, and failure distribution',
    methods: [
      ['Multi-start hardening', 'Change start horizontal offset, orientation, and other conditions, re-solve for deviated states.', command('harden-i5gs-teacher')],
      ['Independent Holdout acceptance', 'For deviations not participating in training, record complete passes, collisions, first divergences, and times.', train('harden-wr1636-neural-teacher')],
      ['Perturbation recovery evaluation', 'Record recovery ability after deviation, locate intervals needing resampling.', 'experiments/evaluation/benchmark-recovery.mjs'],
      ['Cornering and landing specialization', 'Measure drift initiation, drift release, landing, and action continuation separately, then feed conclusions back to action generation.', lab('bend-training')],
      ['Continuous drift entry and action enumeration', 'Fix existing corner entry strategy, compare waiting time and input holding time for drifting again after drift release.', lab('repeat-training')],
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
