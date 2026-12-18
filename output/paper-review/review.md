# Popkart Lab Paper Review Comments

This is the review record before modification. The new author is **Han Zheng** (Infron AI Lab), see [Revised Manuscript](../../docs/paper/main.pdf). The following comments and line numbers refer to the [LaTeX Source Manuscript](original/main.tex) (SHA-256 prefix `981d2774a067`) and [16-page PDF](original/main.pdf) (`fb80610cf63b`) from 2026-12-17.

**The major revision recommendation for the original manuscript is significant.** The paper's most convincing result is improving a high-level baseline from 90.984 seconds to 90.192 seconds by modifying ordered inputs under the same car, track, and timing rules, with results reproducible by an independent implementation. The most worthy research question is, **how to preserve the discrete states relied upon by the latter segment after speeding up the former segment, and verify that the speedup indeed occurs at the finish line?**

Retain the search method from Section 4 and the specific failure cases from Section 6. Place which states can be reproduced by each backend in the main text, and present the performance evolution as a case study. Use neural students as a separate generalization experiment and remove assertions of global optimality and online record certification. With these changes, the core conclusion will still have sufficient technical weight.

[Line-by-line review table, 81 trajectories](replay-audit.csv) · [Original readings, verification code, and running instructions](../../docs/paper/verification.zip)

### Actual Revisions in This Round

- The revised manuscript's main title is *Trajectory Optimization in KartRider*, with the subtitle *Rank Reversals in Short-Horizon Search*. The author is **Han Zheng** (Infron AI Lab). The research subject is the Village Highway time attack in KartRider, with experiments conducted in KartSim. The alternative titles and abstract from the review period are retained in the third part of the text below for comparison.
- Section 4 discusses the risks of selecting short segments for finish line inputs and two-lap five-boost timing grids using Village Highway 44 entries. Section 7 presents the evaluation method. Similarly, retaining 20 entries, sorting by order at the hairpin exit leaves 0/6 tied fastest entries, grouping by whether EX is used on the bridge leaves 10 entries, resulting in 3/6, and sorting by order at the first jump leaves 5/6. Grouping was selected after reviewing data and awaits independent verification.
- Sections 2, 5, and 6 calibrate timing, cross-implementation step-by-step comparison, and model pairing results, respectively. Appendix B recalculates using the actual car trajectory of v66 with fixed cross-sections, using a different measurement method than the old table reviewed below. Appendices C and D detail the reproduction path and validation scope.
- The global optimality, cross-hardware full state consistency, uniform GPU acceleration factor, and online ranking in the original manuscript lack sufficient independent evidence. The new version retains verifiable conclusions and applicable conditions. The equal budget search, entirely new test set, and cross-device verification listed below remain suggested experiments.

## I. Six Conclusions to Prioritize Before Submission

### 1. Unify Timing Baseline, Recalculate Abstract, Figure 2, and Table 3

**Location** L50–52, 80, 123–128, 205, 332–362, 375–403, 493, 527.

Start from stationary on the same Node for [Original WR00](../../results/wr-1636/wr00-1m30s984-stock1636.trajectory.json), [macro-v1](../../results/wr-1636/record-1636-macro-v1.trajectory.json), and [CUDA v66](../../results/wr-1636/record-1636-cuda-v66.trajectory.json). Except for full steps, the following are linear interpolations calculated using car positions from the two frames before and after gate passage, in ms.

| Input | KartSim Full Step | Z-Plane at Start of Course | Z-Plane at First Point of C++ Route | Linear Interpolation at Actual Gate Triangle |
|---|---:|---:|---:|---:|
| Original WR00 | 90,984 | 90,983.133 | 90,983.769 | 90,983.855 |
| macro-v1 | 90,984 | 90,982.975 | 90,983.611 | 90,983.699 |
| CUDA v66 | 90,192 | 90,184.785 | 90,185.421 | 90,185.513 |
| Original WR00 to v66 Savings | **792** | 798.348 | 798.348 | 798.342 |

- The abstract's main result is stated as **792 ms, 99 steps of 8 ms, approximately 0.87%**. v66's two laps were 45.632 and 44.560 seconds, with zero hard collisions, zero resets, and 6 light scrapes. Using full steps to 1:29.880 is still 312 ms short. The speed difference from full steps and the time remaining until the next frame should be reported separately.
- Original WR00's input is consistent with the imported snapshot. [Scene Exporter L62](../../experiments/highway/native/export-scene-1636.mjs#L62) reads macro-v1. Repackaged into the project's binary format, macro-v1's SHA-256 matches `wr00_ticks.bin`, while Original WR00 differs. The paper's 798.19 ms can be interpreted as **macro-v1 to v66, interpolated at the Z-plane of the route's first point**. If this is to be retained, the comparison object must be clarified.
- Equation (4) uses a start Z of approximately −520.68634 m. [Native Solver](../../experiments/highway/native/coord1636.cpp#L94) takes `route[0].z = −520.736328125` m. [KartSim](../../KartSim/client/src/world/gates.ts#L41) determines lap counting in [Route State](../../KartSim/client/src/world/route-state.ts#L96) by checking intersection of directed line segments with two triangles. The "exact 3D finish time" cannot be shared among the three. It is recommended to use full steps as the primary metric for ranking, and linear interpolation at the same gate face as a secondary metric, marked as an estimate, with the formula and coordinates provided. Multiple interpolated times may fall within the same full step, thus the term "strictly monotonic" should also be removed.
- [Publisher L99–124](../../experiments/highway/native/verify-and-save-1636.mjs#L99) uses the same input values for `exactFinishMs`. Two replay runs verified the full step results and final positions, and it is not possible to claim sub-frame values were also independently verified based solely on this process. It is recommended to save preceding and succeeding positions, gate identifiers, original input hashes, and recalculation values simultaneously during export.

### 2. Rephrase Physical Consistency as Measured Results with Checkable Ranges

**Location** L50–52, 70, 79, 135–165, 209–212. It is recommended to split Table 1 into two tables: Correctness and Throughput.

For 70 optimized trajectory and WR00–WR10 total 11 reference trajectories, Node raw input, Node normalized input, and local C++ raw input are compared one by one. Truncated by first completion, a total of **918,040 8 ms steps** at the end. All 81 are completed in Node, with hard collisions and resets at 0.

| Comparison | Evidence in This Work | Scope Usable in Paper |
|---|---|---|
| Node Raw and Normalized Input | 52 input bytes changed, 81 gradually converged on 14 checked items | Normalization of this batch of inputs preserved the tested behavior |
| Node and C++ | 81 gradually achieved full consistency on 13 items including XYZ position, velocity, EX value, etc. The 14th item, collision count, was only fully consistent for 74 items | Clearly report fields, sampling frequency, compilation options, and exceptions |
| C++ vs. CUDA | [Existing CUDA validator](../../experiments/highway/native/cuda/cuda_verify1636.cu#L75) compares CPU and GPU 0-run end states for an input | End state 420-byte comparison, missing full field evidence for each substep |
| C++ and Metal | [Existing Metal validator](../../experiments/highway/native/metal_verify1636.mm#L137) checks partial values, bisects and samples replays | Provide actual checked fields and checkpoints, avoid extrapolation to all states |

**Specific Counterexamples** WR03–WR09 all show `resultCrashCount` differences at step 3160 from the start, where Node is 1 and C++ is 2. [KartSim L46–55](../../KartSim/client/src/driving/collision-events.ts#L46) merges repeated counts within 2 seconds, and [C++ L1231](../../experiments/highway/native/sim1636.hpp#L1231) accumulates at low wall hits. It is recommended to record raw contacts, game settlement counts, and project-defined hard and light collisions separately. If claiming bitwise consistency across backends, first unify semantics and compare field by field for agreed-upon fields, outputting the position, field, and value of the first divergence. A single identical final state cannot rule out mid-way divergences and subsequent reconvergence.

**Empirical Evidence for Replacing "Chaos Barrier"** On the same arm64 host, using Apple Clang 21, C++20, `-O3` compared explicit `-ffp-contract=off`. The velocity component of the original WR00 first differed at step 11, and the position component at step 39. The default build did not finish within the original input duration. v66 differed at steps 10 and 32, respectively. Please specify the compilation environment and distinguish between the first numerical divergence, the first discrete event divergence, and the loss of finish capability. Existing evidence supports "sensitive to rounding and event timing," but has not yet provided Lyapunov exponents, exponential fitting intervals, or proof that all 1 cm perturbations will fail.

### 3. Rewrite EX Mechanism to Avoid Treating Light Scrapes as Replenishments

**Localization** L95–117, 217–221, 370, 393, 416–417, 434–435, 518–525. Effective values for front and back ends should be taken from the loaded [1636 Scenario Configuration](../../experiments/highway/native/scene_1636.json) and cross-checked with runtime.

| Item | Draft Wording | This Review and Recommendation |
|---|---|---|
| EX Available Threshold / Capacity | 1,000 / 1,000 | **208 / 1,040**. [Trigger Condition](../../KartSim/client/src/driving/vehicle-commands.ts#L108) and [Delayed Trigger](../../experiments/highway/native/cuda/cuda_bridge1636.cu#L260) both read parameters. The range 640–1,000 in L218 also needs to be corrected accordingly. |
| Nitro Nominal Duration | 3,112 ms | `normalBoosterTime = 3,107` ms. Separate configuration duration and 8 ms sampling duration. |
| Escape Force | 4,916 | `driftEscapeForce = 4,928`, approximately 2.139 times relative to 2,304 |
| v66 Light Collisions and Replenishment | 6 times, totaling +1,500 | Only **2** of the 6 light collisions passed the speed loss check after 500 ms, and the wall replenishment term is approximately **499.2** |
| Low Speed EX | 4 full 2.58x | Displayed speeds before four activations were approximately 253.85, 195.11, 246.22, and 196.28 km/h. Only the 2nd and 4th activations started at low speed; the multiplier was re-evaluated during execution. |
| Finish Line EX | 161 / 1,000, 16.1% | 160.535 / 1,040, approximately **15.44%**. |

v66's speed losses for the six windows are **2.60, 4.49, 64.62, 3.01, 2.63, 67.40 km/h** respectively, with only the 3rd and 6th reaching 50. Both settlements had charging enabled, with the wall term being `(0.15 + 0.09) × 1040 = 249.6` each time. Automatic replenishment or EX consumption also occurred in the same step, with actual net changes of approximately +250.016 and +241.600. See [Delayed Settlement](../../KartSim/client/src/driving/collision-gauges.ts#L112) and [Thrust Multiplier Calculation](../../KartSim/client/src/driving/continuous-motion.ts#L166). It is recommended to draw a 500 ms time graph from wall contact to settlement, overlaying speed, EX amount, and trigger moments. The measured change from v34 to v35 can be described as light scrapes 3→6, qualifying settlements 0→2, leaving net timing contributions for control experiments.

Tabulated at the end of each 8 ms step for `physicsState`, v66 indeed has 11 steps with 0, an occupancy of approximately 99.90%. Actual indices are 186, 5803, 10971–10979, with a continuous trailing gap of 72 ms. L416's "3 steps at start and 8 steps at end" and the corresponding cases in Table 5 need version and sampling phase verification.

### 4. Change Proposition 1 to Local Search and Resource Utilization Analysis

**Locate** Titles, L52, 77–82, 328–330, 405–442, 490–493. Suggest removing "within 0.1%", "20–70 ms theoretical headroom", and "sub-1:29.88 infeasible", along with the red theoretical lower bound band in Figure 2.

Currently, there is only an **upper bound on the shortest time** provided by one feasible trajectory. To obtain a numerically meaningful lower bound, at least four gaps are needed.

1. As defined in L410, any curve contained within the corridor is selectable, and a constant point can make the length 0. Constraints for start/end gates, sequential check gates, direction, and a complete lap route must be specified. Overpasses and jump ramps still require hierarchical connectivity.
2. An additional 1 m clearance will shrink the feasible set, potentially excluding legitimate trajectories that allow light grazing. If path relaxation is used for the lower bound, it must be proven to cover the projections of all legitimate trajectories. The graph construction algorithm, discretization error, shortest path coordinates, and verification program must also be published. A path shorter by 0.37% does not equate to a time faster by 0.37%.
3. The paper does not independently derive an average speed upper bound applicable to all strategies. The duration, low-speed coverage, and release positions of the four EX runs differ. Extrapolating the gain from one uphill sample linearly cannot conclude that "an additional 2,230 points must be obtained." A flying lap cannot be used to constrain the optimal time for two laps starting from a standstill independently.
4. The speed, slip, and stock at the same cross-section differ for two laps. Segment-wise optimal selection and summation generally cannot be seamlessly connected. A finite number of searches failing to find a faster solution can only constrain the operations, starting point, and budget of the current test.

Suggest renaming the subsection to **Where does local search stop improving?** and changing "Theoretical Hard Limit" in Table 4 to "Benchmark, Measurement Method, Explored Range". If 442,971 zero-improvement steps are retained, list the neighborhood definition, coverage, and candidate deduplication rules. It is possible to discuss which windows' speedups have not yet translated to the finish line.

### 5. Explain that the action corrector modifies input and provide applicability conditions

**Locate** L201, 209–221, 223–260. Change "isomorphic" to an actionable "action correction based on discrete states", or strictly define state mapping, reversibility, and the preserved transition relations.

I extracted the shared host functions from [`transduceTick`](../../experiments/highway/native/cuda/cuda_bridge1636.cu#L115), starting from step 0 with native scene and two initial register values of 0, and progressively executed the JSON inputs that have legally finished. This check targets the full assertion in L221 and does not reproduce a specific window from a GPU search.

| Trajectory | Steps with Modified Input | First Action Change | First Car State Change | Until End of Original Input |
|---|---:|---:|---:|---|
| v61 | 40 | 5844 | 5884 | Position differs from step 7683, did not finish |
| v65 | 20 | 5842 | 5882 | Still 90.200 s |
| v66 | 18 | 5842 | 5882 | Still 90.192 s |

For example, `(5,1)` at step 5842 in v66 was removed, and `dualBoosterState` at step 5882 changed from its original value of 8 to 6 after processing. **Same score, same trajectory, same internal state, and same button inputs are four different propositions.** Clean up redundant edges, normalize key sequences, and actively repair timing should be written out separately with input and acceptance conditions. The first two should be made into replay tests, and the latter should report gains and failure rates. In formula (5), add the lower bound of 18 m/s for the velocity denominator, the one-sided resource deficit, the slot penalty, and the two gain branches, or explicitly write it as a simplified formula and cite [Full Implementation](../../experiments/highway/native/cuda/cuda_bridge1636.cu#L631).

### 6. Reorder Table 2 to distinguish center reproduction, offset verification, and method gain

**Positioning** L52, 73, 81, 267–302, 490–493. Core of Table 2 is suggested to be changed to compare from the same start point. Criteria for passing are 1587 zero-collision full lap, 1636 zero-hard-collision and no-reset finish. Cars have different specifications, listed separately.

| Task and Condition | Fixed Key | NeuroStudent | Supported Conclusion |
|---|---:|---:|---|
| 1587 pet800, first two turns, 25 offset | 25/25 | 25/25 | Same time from start point, select round 0 BC |
| 1587 pet800, first five turns, 14 offset | 12/14 | 12/14 | Failed at -0.32, -0.20 m on both sides |
| 1587 pet800, two laps center, 16 ms | 1/1 | 1/1 | 6,213 keycodes identical, gate line interpolation 99.395 s, full step 99.408 s |
| 1587 pet800, two laps non-zero offset | 0/4 | 0/4 | ±0.01, ±0.03 m |
| 1636 stock, WR01 two laps center, 8 ms | 1/1 | 1/1 | 91.296 s, 3 light scrapes. Teacher is WR01 |
| 1636 stock, WR01 two laps non-zero offset | 0/10 | 0/10 | ±0.01, 0.03, 0.06, 0.10, 0.15 m, all positive and negative |

The first two rows are from [Verification from Same Start Point](../../results/i5gs/teacher-v2/review-20261212/pet800.json) and [Two Turns](../../results/i5gs/teacher-v2/neural-bend12-pet800/report.json), [Five Turns](../../results/i5gs/teacher-v2/neural-bend12345-pet800/report.json) reports. The last four rows are obtained by re-running with weights from this reload of [1587](../../results/i5gs/teacher-v2/neural-full-2laps-pet800/model.json) and [1636](../../results/wr-1636/neural-wr1636/model.json), compared to fixed key from the same start point. Among 1636's 10 offsets, the student's first hard collision occurred 7 times earlier, 2 times the same, and 1 time later than fixed key. This better illustrates the current correction effect than listing 0/10 alone. v66's 90.192 s belongs to open-loop search.

- **Correct attribution.** Two-turn archives only have BC round 0, `trainAcc = 1.0`, and 99.1% in the table corresponds to `meanNitroAlignPct`. Five-turn selected round 2, with training accuracy around 99.96%, and 1587 throughout selected round 5 at 100%. Temporarily remove accuracies without corresponding logs. 0/14, 7/14, 25/25 across different starting points and training configurations cannot be treated as the same ablation. Two-turn training offset covers -0.34 to +0.41 m; the 41-point wide range test should report subsets within and truly outside the interval separately.
- **Rename Validation Set.** [1587 Trainer](../../experiments/training/train-i5gs-neural-teacher.mjs#L434) uses holdout to select rounds and for early stopping at L488. [1636 Trainer](../../experiments/training/train-wr1636-neural-teacher.mjs#L473) also uses it to select models. Existing data is listed as validation, with offsets, in-turn steering perturbations, and one-frame action delays that were never used for model selection archived separately. After fixing the models, report the number of rescues, new failures, first hard collision positions, and successful completion times in a paired manner.
- **Clearly describe the two trainers separately.** The current [1587 Encoding](../../experiments/highway/core/i5gs-closed-loop-teacher.mjs#L216) includes reference line preview, reference drift, and next nitro distance, with a Fourier period of 8,000 m and 10 frequencies. [1636 Encoding](../../experiments/highway/core/wr1636-runtime.mjs#L559) also has a period of 8,000 m and 12 frequencies. The 7,543.081 m in equation (7) does not correspond to these two implementations. Explain which reference information can still be read without a global clock, and fix the respective encoders for the old 60/68-dimensional models.
- **Provide Label Source.** 1587 annotates divergence with the closest keycode to the reference trajectory within 1.5 m, with weights for transfer, nitro, and EX as 3.5, 6, and 8 respectively. [1636](../../experiments/training/train-wr1636-neural-teacher.mjs#L342) includes direction correction rules, with a main teacher edge weight of 2.5, and subsequent sampling using 3.0/2.5 m and out-of-bounds counts. Equation (8) cannot describe both simultaneously. It is suggested to distinguish "spatial matching pseudo-labels" from the expert queries in [Original DAgger](https://proceedings.mlr.press/v15/ross11a.html), and show whether labels can bring the car back to the correct route after deviation.

## II. How to Enhance Persuasiveness with Minimal Supplementary Experiments

### Two Insights Directly Extractable from Archives

- **Selecting a slice changes candidate ranking.** [After removing parent schemes and CUDA references from the bridge trial](../../results/i5gs/teacher-v2/stock-1636-sub90/v61-bridge-search.json), all 20 quintic EX schemes at step 10,310 led the 24 quartic EX schemes by their corresponding slice, and the ranking of the two groups completely reversed by the finish line. The EX activation sampling for the end slope of the two groups were 528 and 880 ms respectively. The original [per-item audit](../../results/i5gs/teacher-v2/stock-1636-sub90/v61-bridge-audit.json) also recorded steering and drift modifications. Therefore, it can be proven that selecting the top 20 based on early speed in this batch of inputs would eliminate all of the ultimately fastest schemes, and an independent causal effect of a keypress cannot be estimated from it.
- **Successful trigger and timely resource replenishment are two acceptance points.** In the [Five-Boost Timing Grid](../../results/i5gs/teacher-v2/stock-1636-sub90/v66-five-audit.json), there are 25 timing combinations for each of the two laps. Excluding two original control runs, 26 out of 48 modifications triggered the target mini-boost twice, and only 2 maintained the originally planned nitro activation and boost replenishment times. This short segment experiment did not test lap wins. It is suitable for determining the minimum backward simulation depth for local search to any event.


### First, answer a causal question

**After improving local speed, can state restoration allow more candidates to maintain their advantage until the finish line?** This is a more verifiable and more representative question of algorithmic contribution than "how many versions have been experienced."

1. **First, perform paired repetitions.** Pre-select drift initiation, refill, jump, and final corner windows on WR00, v34, and v60. Each window shares the parent input, legal prefix, candidate mutation, random seed, and original suffix. First, compare repair switches with identical candidates, removing search randomness. Save the car state before and after the seam, the first missed trigger, and the first wall collision. Also set up sampling long runs for pruned candidates to estimate the guardrail false positive rate.
2. **Then, perform equal budget search.** The baseline is local edge search at fixed time indices. Compare the full method with versions that sequentially remove action restoration, geometric separation transplanting, state constraints, and gradual progress filtering, using the same batch of parent schemes. It is recommended to use at least 5 paired seeds for each configuration. The main table compares by the same total simulation ticks, and also reports results by wall-clock time, total GPU hours, and the number of manual window selections and donors.
3. **Report effective gains.** For each group, provide the number of legal finishes / attempts, the proportion of runs at least one full step faster than the parent scheme, the number of ticks required for the first improvement, the final best full step, and the interpolation difference within the same gate. Display the discrete degree by parent trajectory and seed; consecutive frames of a single trajectory cannot be considered independent repetitions. If only one experiment can be supplemented, do item 1 first.
4. **Perform independent ablation on the neural part.** Under the same hard teacher, same training offset, and budget, sequentially control scalar / Fourier, ordinary / edge-weighted, BC / full aggregation / filtered aggregation. Compare with fixed key sequences side-by-side. If only old archives can be used, negative results should be retained and rows relabeled as historical cases.

### Speed tables should be calculable from raw readings

Recalculate every 11,373 steps per race for WR00 as specified in Table 1. The table below is for arithmetic checks within the manuscript only, not for actual hardware measurements this time.

| Backend | In-draft races/sec | Steps/sec calculated from races | In-draft steps/sec | Relative speed calculated from races |
|---|---:|---:|---:|---:|
| Node | 24.2 | 275,227 | 155,000 | 1× |
| C++ | 400.9 | 4,559,436 | 4,560,000 | 16.57× |
| Metal | 7,615 | 86,605,395 | 52,700,000 | 314.67× |
| 4 × RTX 4090 | 434,816 | 4,945,162,368 | 4,950,000,000 | 17,967.60× |

L52's 31,900× is not yet suitable for citation. If the number of races and steps come from different batches or different peak lengths, they should be listed separately. [CUDA kernels](../../experiments/highway/native/cuda/sim1636_cuda.cuh#L984) allow threads to rerun the same input, and [timing programs](../../experiments/highway/native/cuda/cuda_verify1636.cu#L149) use the slowest device kernel execution time as the denominator. Please distinguish between parallel replays of the same input, candidate search for different inputs, and end-to-end performance including transfer, filtering, and verification. Supplement with hardware, compilation parameters, batch size, warm-up, number of repetitions, and original time. Provide device logs for Hopper and Blackwell separately. GPUs were not run this time.

### Charts and text that can be directly corrected at present

| Location | Suggested Modification |
|---|---|
| §2.1–2.3, L91, 121 | 8 ms includes 4 2 ms substeps, 16 ms includes 8, see [frame clock](../../KartSim/client/src/vehicle/frame-clock.ts#L35). 1587's `stock` 3955.56, `pet800` 4755.56, diagnostic `fittedGarage` 5340 columns. Original KSV equipment not uniquely decoded, written as candidate configurations with directory basis. |
| §3, L160–162 | [Metal implementation](../../experiments/highway/native/sim1636.metal#L210)'s compensation expansion includes 8 terms, call point at [steering angle decay](../../experiments/highway/native/sim1636.metal#L716). Remove unverified "degree-6 minimax" and "drift decay". Explain `Math.fround`'s actual nesting order. |
| Figure 1, PDF p.6 | Frame 4 line to Frame 5 passes over Frame 6 text. Draw search loop and student training as two paths, labeled v66 and WR01 respectively. Only selected entrants proceed to double replay, caption clearly states number of participants at each screening level. |
| Figure 2, Table 3, pp.9–10 | Source diagram has 24 handwritten waypoints, current directory contains 70 optimization archives with 57 distinct full-lap times, 56 faster than WR00. Version number, strict improvement count, and number of online certified records are counted separately. Suggest automatically plotting step curves from the list, with cumulative computation budget prioritized on the horizontal axis. R2's v6→v34 is 472 ms, 59 steps. The 480 ms, 60 steps in the text should be counted from v5. Explain `4*` in the table. |
| Table 5, p.12 | Add parent scheme, window, evaluation endpoint, budget, completion rate, and evidence file. Separate columns for "local slowdown", "two-lap net change", and "did not finish". Short segment negative results are insufficient to rule out all variants of a particular run. |
| Table 7, p.15 | Summing frame by frame yields L1 **45,630.08**, L2 **44,553.46** ms, difference **−1,076.62** ms. Table bottom shows full-lap 45,632, 44,560, and −1,072. List segment interpolation and full-lap separately, explain start/end gate residual. Excluding the two start segments, count based on absolute differences in the table of 0.6–3.1 ms as **14/23**, write L418 as 17/23. The last segment is approximately 171.54 m long. |
| §7 and Appendix C | [Local compatibility check](../../apps/training-lab/src/kartweb-export.mjs#L273) supports "meets local export conditions". If online verification and ranking are written, include server receipts with dates and leaderboard snapshots. Limiting single-step edge count does not limit the cost of the entire replay. Remove broad safety assurances, keep verification protocol and trust boundary in the main text. |
| Appendix A, C | A's title promises struct layout, can supplement field offsets and byte order, or remove the latter half of the title. C is currently a path list. Add version, resource hash, command, expected output, and differential failure conditions. Supplement L417's `cuda_resbeam1636` and geometric shortest path solving materials; the current directory did not find corresponding independent implementations. |

## III. Suggest changing to a paper focused on verification and search

**Alternative Title** *State-Aware Input Search and Deterministic Replay in Hybrid Racing*

**English Abstract Example** The following adopts the scope of this verification. Before using new numbers, the review protocol, version, and data should be archived together.

> Small changes to a racing input sequence can alter discrete boost and drift events thousands of steps later. We study how to improve such sequences while preserving replayability in an independent simulator. Our search combines checkpointed simulation, state-dependent rescheduling of input events, and progress-based pruning. On a two-lap KartSim course with a fixed stock vehicle, the best sequence reduced the recorded finish time from 90.984 to 90.192 seconds, a gain of 99 control steps, with six light wall contacts and no hard crashes or resets. Across 81 archived sequences, a C++ implementation matched the reference runtime’s positions and velocities at all 918,040 control-step boundaries. Collision counters differed on seven sequences. In a separate imitation study, both full-race students reproduced their respective teachers from the nominal start. Neither completed a clean run on the tested nonzero starting offsets. These results distinguish reproducibility of a fixed trajectory from recovery under perturbations.

**Body Arrangement** Start with a figure illustrating "front segment faster by one frame, rear segment missed trigger". Introduction and recent work 1 page, task and verification protocol 1 page, search method 2 pages, correctness and system performance 1.5 pages, ablation and failure cases 2 pages, student generalization and limitations 1 page, conclusion 0.5 pages. Move version history, parameters, and complete sector table to the appendix. Unify "zombie", "suicide", and "landmine" to observable events like missed trigger, premature cancellation, and redundant input.

**Related Work** [Go-Explore](https://www.nature.com/articles/s41586-020-03157-9) is suitable for comparison with archive replay and relay search. [Brax](https://datasets-benchmarks-proceedings.neurips.cc/paper_files/paper/2021/hash/d1f491a404d6854880943e5c3cd9ca25-Abstract-round1.html) can be used to discuss batch physics simulation. Suggest supplementing with [Replay Input Optimization of TMInterface](https://donadigo.com/tminterface/param-config) and [Joint Planning of Racing Lines and Speeds](https://arxiv.org/abs/1902.00606), specifically comparing fixed-time mutation, discrete state correction, and endpoint verification. Without equivalent budget experiments, it is inappropriate to make general judgments about the superiority or inferiority of RL, MPPI, and CMA-ES.

**Layout and Submission**	The 16-page manuscript concludes the main text on page 13. Table 2's body is approximately 5.9 pt, and Figure 2's annotations are about 4.4 pt. Split tables, remove the overly long last column, and allocate font size space to numerical values. Technical reports may retain their current custom styles. If organized according to [NeurIPS 2026 Submission Guidelines for Evaluations & Datasets](https://neurips.cc/Conferences/2026/CallForEvaluationsDatasets) and [Reviewing Standards](https://neurips.cc/Conferences/2026/EvaluationsDatasetsReviewerGuidelines), official formatting is required, with 9 pages for the main text, and core executable benchmarks must be accessible. Differentiate custom styles from the formal conference template and remove the "proceedings" text preset by [L75](original/neurips_2026.sty#L75). If pursuing the evaluation route, core deliverables should include a versioned replay set, cross-implementation consistency tests, and robustness protocols without hyperparameter tuning.

**Compilation Check** Successfully compiled offline using Tectonic in an independent temporary directory. Two line width overflows at L161–162 and L218–219, approximately 4.49 pt and 13.71 pt. Split long parameters and boolean conditions onto new lines. BibTeX issued volume/issue warnings for [`fuchs2021super`](original/references.bib#L129); change according to [original paper](https://doi.org/10.1109/LRA.2021.3064284) to `@article` and `journal`.

## IV. Scope of Review

Verified using local KartSim `c964a6e7`, Node v26.12.0, Apple Clang 21. Car 1636 is stock, speed gear 7, 8 ms, manual double boost; Car 1587 is pet800, 16 ms, automatic double boost. Completed two sets of full-model inference, Node and C++ replays of 81 existing trajectories, and comparison of some host functions. Did not retrain networks, redo searches, test Metal/CUDA hardware, or submit to online leaderboards. Archived 60/68-dimensional networks are paired with reports. Opinions on global optimality and unobserved hardware in the text are limited to whether current evidence sufficiently supports the respective propositions.
