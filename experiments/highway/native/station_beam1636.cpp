/**
 * station_beam1636.cpp — Station-Synchronized Gate DP Beam Solver (10-Core C++20)
 * for stock-1636 (Light Knight Xun) on village_R01 (2 laps, 8ms native ticks).
 *
 * WHY THIS BEATS TIME-SYNCHRONIZED BEAM AND OPEN-LOOP SPLICING:
 *   1. ZERO hairpin-suicide: Gates span cleanly across hairpins (e.g. 6850m -> 7080m).
 *      Nodes are ranked ONLY after crossing Gate G_{k+1} by TRUE arrival time t(G_{k+1}),
 *      exit speed, and Pareto-diverse resource buckets (sl, exBucket, lat, hdg, spd).
 *      A car that blows into a hairpin wall NEVER crosses G_{k+1}!
 *   2. ZERO splice mismatch: Every Gate G_{k+1} survivor carries its exact continuous
 *      400-byte KartState and full 8ms key-edge prefix from startTick.
 *   3. FULL macro exploration: Expands REF (seed) + ALL 10 world-record donors (WR01..WR10)
 *      + st=2 short-boost upgrades over st=3/10 + closed-loop SUPER50 50.2° surfing +
 *      L+R overlap counter-steer + explicit nitro & EX ignition.
 *   4. TINY RAM (~20 MB for entire 7,543m 2-lap race!): Inner gate beam frees its history
 *      at every gate boundary.
 */
#include "loader.hpp"
#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <string>
#include <thread>
#include <unordered_map>
#include <unordered_set>
#include <vector>

using namespace sim1636;
using TickVec = std::vector<std::vector<EdgeEvent>>;

static TickVec streamToVec(const TickStream& ts) {
  TickVec out(ts.nTicks);
  for (int t = 0; t < ts.nTicks; ++t) {
    out[t].assign(ts.ev.data() + ts.off[t], ts.ev.data() + ts.off[t] + ts.cnt[t]);
  }
  return out;
}

static void saveTicksBin(const char* outPath, const TickVec& ticks) {
  int32_t nTicks = (int32_t)ticks.size();
  std::vector<int32_t> off(nTicks), cnt(nTicks);
  int32_t total = 0;
  for (int i = 0; i < nTicks; ++i) { off[i] = total; cnt[i] = (int32_t)ticks[i].size(); total += cnt[i]; }
  std::vector<EdgeEvent> ev;
  ev.reserve(total);
  for (const auto& tk : ticks) ev.insert(ev.end(), tk.begin(), tk.end());
  FILE* fp = std::fopen(outPath, "wb");
  if (!fp) return;
  int32_t hdr[2] = { nTicks, total };
  std::fwrite(hdr, 4, 2, fp);
  std::fwrite(off.data(), 4, nTicks, fp);
  std::fwrite(cnt.data(), 4, nTicks, fp);
  if (total > 0) std::fwrite(ev.data(), 2, total, fp);
  std::fclose(fp);
}

static void saveTicksJson(const char* outPath, const TickVec& ticks, double exactMs, int finishMs) {
  std::string binPath = std::string(outPath) + ".bin";
  saveTicksBin(binPath.c_str(), ticks);
  FILE* fp = std::fopen(outPath, "w");
  if (!fp) return;
  std::fprintf(fp, "{\"format\":\"kartweb-trajectory-v1\",\"vehicleId\":1636,\"trackId\":\"village_R01\",\"laps\":2,\"speed\":7,\"dualBoostAuto\":false,\"startOffset\":0,\"tickMs\":8,\"totalTicks\":%zu,\"finishMs\":%d,\"exactFinishMs\":%.3f,\"ticks\":[",
    ticks.size(), finishMs, exactMs);
  for (size_t t = 0; t < ticks.size(); ++t) {
    if (t > 0) std::fputc(',', fp);
    std::fprintf(fp, "{\"tick\":%zu,\"timeMs\":%zu,\"edges\":[", t, t * 8);
    for (size_t j = 0; j < ticks[t].size(); ++j) {
      if (j > 0) std::fputc(',', fp);
      std::fprintf(fp, "{\"action\":%u,\"down\":%s}", ticks[t][j].action, ticks[t][j].down ? "true" : "false");
    }
    std::fputs("]}", fp);
  }
  std::fputs("]}\n", fp);
  std::fclose(fp);
}

struct AccSnap {
  bool leftHeld, rightHeld, rawDriftHeld;
  int8_t rawSteer;
  uint8_t forwardSource;
};

static inline AccSnap snapAcc(const KartState& s) {
  return { s.leftHeld, s.rightHeld, s.rawDriftHeld, s.rawSteer, s.forwardSource };
}

static inline void appendReconcile(const KartState& cur, const AccSnap& tgt, std::vector<EdgeEvent>& out) {
  if (cur.rawDriftHeld && !tgt.rawDriftHeld) out.push_back({ 4, 0 });
  else if (!cur.rawDriftHeld && tgt.rawDriftHeld) out.push_back({ 4, 1 });
  if (cur.forwardSource > 0 && tgt.forwardSource == 0) out.push_back({ 2, 0 });
  else if (cur.forwardSource == 0 && tgt.forwardSource > 0) out.push_back({ 2, 1 });
  if (cur.leftHeld && !tgt.leftHeld) out.push_back({ 0, 0 });
  if (cur.rightHeld && !tgt.rightHeld) out.push_back({ 1, 0 });
  if (tgt.leftHeld && tgt.rightHeld) {
    if (tgt.rawSteer > 0) {
      if (!cur.rightHeld) out.push_back({ 1, 1 });
      out.push_back({ 0, 1 });
    } else {
      if (!cur.leftHeld) out.push_back({ 0, 1 });
      out.push_back({ 1, 1 });
    }
  } else {
    if (!cur.leftHeld && tgt.leftHeld) out.push_back({ 0, 1 });
    if (!cur.rightHeld && tgt.rightHeld) out.push_back({ 1, 1 });
  }
}

static inline double computeExactFinishMs(const KartState& s, float prevP, float L2) {
  float dp = std::max(0.01f, s.progress - prevP);
  float over = std::max(0.f, s.progress - L2);
  return static_cast<double>(s.finishMs) - (over / dp) * 8.0;
}

struct TracedDonor {
  std::string id;
  TickVec ticks;
  std::vector<float> stations;
  std::vector<AccSnap> preAccs;
  std::vector<KartState> states;
  double exactMs = 1e9;
  int finishMs = 0;

  void build(const Sim1636& sim, const KartState& init, const TickStream& ts, const std::string& name, float L2, bool saveStates = false) {
    id = name;
    ticks = streamToVec(ts);
    stations.resize(ticks.size());
    preAccs.resize(ticks.size());
    if (saveStates) states.resize(ticks.size());
    KartState s = init;
    float prevP = s.progress;
    for (int t = 0; t < (int)ticks.size(); ++t) {
      preAccs[t] = snapAcc(s);
      stations[t] = s.progress;
      if (saveStates) states[t] = s;
      sim.stepTick(s, ticks[t].empty() ? nullptr : ticks[t].data(), (int)ticks[t].size());
      if (s.finished) {
        exactMs = computeExactFinishMs(s, prevP, L2);
        finishMs = s.finishMs;
        ticks.resize(t + 1);
        stations.resize(t + 1);
        preAccs.resize(t + 1);
        if (saveStates) states.resize(t + 1);
        break;
      }
      prevP = s.progress;
    }
  }

  int tickAtS(float targetS) const {
    auto it = std::lower_bound(stations.begin(), stations.end(), targetS);
    int idx = static_cast<int>(it - stations.begin());
    if (idx >= (int)ticks.size()) idx = (int)ticks.size() - 1;
    return std::max(0, idx);
  }

  double exactTimeAtS(float targetS) const {
    int idx = tickAtS(targetS);
    if (idx <= 0) return 0.0;
    float s0 = stations[idx - 1], s1 = stations[idx];
    float f = (s1 > s0 + 1e-4f) ? std::clamp((targetS - s0) / (s1 - s0), 0.f, 1.f) : 0.f;
    return ((idx - 1) + f) * 8.0;
  }
};

struct GuidePt { float s, x, z, tx, tz; };

struct BeamPrim {
  int kind; // -1=REF, -2..-11=donors, >=0=free, 100/101=SUPER50
  int L, R, D, ov, half, nitro, ex, forceSb;
};

struct InnerHistory {
  std::vector<int> parentIdx;
  std::vector<TickVec> chunkEdges;
};

struct GateNode {
  KartState st;
  double exactCrossMs; // exact interpolated time crossing current gate S
  bool isRef;
  int refTick;         // exact seed tick index (valid when isRef)
  TickVec seg;         // edges from startTick up to st
};

static TickVec traceInner(const std::vector<InnerHistory>& hist, int step, int idx, const TickVec& tail, int& rootIdx) {
  std::vector<const TickVec*> chunks;
  chunks.push_back(&tail);
  int cur = idx;
  for (int st = step; st >= 0; --st) {
    chunks.push_back(&hist[st].chunkEdges[cur]);
    cur = hist[st].parentIdx[cur];
  }
  rootIdx = cur;
  TickVec out;
  for (int i = (int)chunks.size() - 1; i >= 0; --i) {
    out.insert(out.end(), chunks[i]->begin(), chunks[i]->end());
  }
  return out;
}

int main(int argc, char** argv) {
  std::string seedBin = "experiments/highway/native/out_coord1.trajectory.json.bin";
  std::string outPath = "experiments/highway/native/out_station_beam.trajectory.json";
  int startTick = 5772;  // default: full Lap 2! Use 0 for full 2-lap race!
  int gateWidth = 220;   // Pareto-diverse survivors carried across each gate
  int innerWidth = 700;  // inner beam width between gates
  int chunkTicks = 2;
  int maxDonors = 10;
  float gateStep = 140.f; // nominal gate spacing (automatically avoids mid-hairpin!)
  int nThreads = std::max(1, (int)std::thread::hardware_concurrency());

  for (int i = 1; i < argc; ++i) {
    std::string a = argv[i];
    if (a == "--seed-bin" && i + 1 < argc) seedBin = argv[++i];
    else if (a == "--out" && i + 1 < argc) outPath = argv[++i];
    else if (a == "--start-tick" && i + 1 < argc) startTick = std::stoi(argv[++i]);
    else if (a == "--gate-width" && i + 1 < argc) gateWidth = std::stoi(argv[++i]);
    else if (a == "--inner-width" && i + 1 < argc) innerWidth = std::stoi(argv[++i]);
    else if (a == "--chunk" && i + 1 < argc) chunkTicks = std::stoi(argv[++i]);
    else if (a == "--donors" && i + 1 < argc) maxDonors = std::stoi(argv[++i]);
    else if (a == "--gate-step" && i + 1 < argc) gateStep = std::stof(argv[++i]);
    else if (a == "--threads" && i + 1 < argc) nThreads = std::stoi(argv[++i]);
  }

  Sim1636 sim;
  KartState init;
  std::vector<RefCheck> checks;
  TickStream ts0;
  if (!sim.track.loadGeoBin("experiments/highway/native/village_R01_geo.bin") ||
      !loadSceneMeta("experiments/highway/native/scene_meta.bin", sim, init, checks) ||
      !ts0.load(seedBin.c_str())) {
    std::fprintf(stderr, "Failed to load native scene or seed %s!\n", seedBin.c_str());
    return 1;
  }

  const float L2 = sim.track.trackLength * 2.f;
  TracedDonor seed;
  seed.build(sim, init, ts0, "SEED", L2, true);
  if (startTick >= (int)seed.states.size()) return 1;
  const KartState startCkpt = seed.states[startTick];
  const float s0 = startCkpt.progress;

  std::vector<TracedDonor> extras;
  const char* donorFiles[10] = {
    "experiments/highway/native/wr01_ticks.bin", "experiments/highway/native/wr02_ticks.bin",
    "experiments/highway/native/wr03_ticks.bin", "experiments/highway/native/wr10_ticks.bin",
    "experiments/highway/native/wr04_ticks.bin", "experiments/highway/native/wr05_ticks.bin",
    "experiments/highway/native/wr06_ticks.bin", "experiments/highway/native/wr07_ticks.bin",
    "experiments/highway/native/wr08_ticks.bin", "experiments/highway/native/wr09_ticks.bin",
  };
  const char* donorNames[10] = { "WR01","WR02","WR03","WR10","WR04","WR05","WR06","WR07","WR08","WR09" };
  for (int i = 0; i < std::min(10, maxDonors); ++i) {
    TickStream tsx;
    if (tsx.load(donorFiles[i])) { TracedDonor d; d.build(sim, init, tsx, donorNames[i], L2, false); extras.push_back(std::move(d)); }
  }

  // Build dense guide from seed
  std::vector<GuidePt> guide;
  float lastS = -1e9f;
  for (size_t i = startTick; i < seed.states.size(); ++i) {
    float si = seed.states[i].progress;
    if (si - lastS >= 4.f || i + 1 == seed.states.size()) {
      size_t ni = std::min(seed.states.size() - 1, i + 4);
      float dx = seed.states[ni].pos.x - seed.states[i].pos.x;
      float dz = seed.states[ni].pos.z - seed.states[i].pos.z;
      float len = std::hypot(dx, dz); if (len < 1e-4f) len = 1.f;
      guide.push_back({ si, seed.states[i].pos.x, seed.states[i].pos.z, dx / len, dz / len });
      lastS = si;
    }
  }
  auto guideAt = [&](float st) -> const GuidePt& {
    auto it = std::lower_bound(guide.begin(), guide.end(), st, [](const GuidePt& g, float v) { return g.s < v; });
    return (it == guide.end()) ? guide.back() : *it;
  };

  // Build smart gate list: place gates roughly every gateStep meters,
  // snapping to spots where seed speed >= 255 km/h & |slip| < 35° (clean straights/exits, NEVER mid-hairpin!)
  std::vector<float> gates;
  float curS = s0 + gateStep;
  while (curS < L2 - 120.f) {
    float bestS = curS;
    float bestCalm = -1e9f;
    for (float probe = curS - 30.f; probe <= curS + 80.f && probe < L2 - 100.f; probe += 15.f) {
      int rt = seed.tickAtS(probe);
      const auto& st = seed.states[rt];
      float spd = std::hypot(st.vel.x, st.vel.z) * 3.6f;
      float slip = std::fabs(std::atan2(st.localRightSpeed, std::max(1.f, st.localForwardSpeed)) * 57.29578f);
      float calm = spd - slip * 2.5f - (st.instantAccelerationActive ? 60.f : 0.f);
      if (calm > bestCalm) { bestCalm = calm; bestS = probe; }
    }
    gates.push_back(bestS);
    curS = bestS + gateStep;
  }
  gates.push_back(L2); // Final gate = exact finish line!

  // Primitives: REF + SEED-PLUS-DELTA (phase ±1, steer nudge L/R/STR, W21 upgrade) + donors + fine primitives + SB + SUPER50
  std::vector<BeamPrim> prims;
  prims.push_back({ -1, 0, 0, 0, 0, 0, 0, 0, 0 });   // REF exact
  prims.push_back({ 200, 0, 0, 0, 0, 0, 0, 0, 0 });  // SEED phase -1t
  prims.push_back({ 201, 0, 0, 0, 0, 0, 0, 0, 0 });  // SEED phase +1t
  prims.push_back({ 202, 1, 0, 0, 0, 0, 0, 0, 0 });  // SEED + nudge Left
  prims.push_back({ 203, 0, 1, 0, 0, 0, 0, 0, 0 });  // SEED + nudge Right
  prims.push_back({ 204, 0, 0, 0, 0, 0, 0, 0, 0 });  // SEED + straighten steer
  prims.push_back({ 205, 0, 0, 0, 0, 0, 0, 0, 1 });  // SEED + force {2:1} st=2 upgrade!
  for (int di = 0; di < (int)extras.size(); ++di) prims.push_back({ -2 - di, 0, 0, 0, 0, 0, 0, 0, 0 });
  prims.push_back({ 0, 0, 0, 0, 0, 0, 0, 0, 0 });
  prims.push_back({ 1, 1, 0, 0, 0, 0, 0, 0, 0 });
  prims.push_back({ 2, 0, 1, 0, 0, 0, 0, 0, 0 });
  prims.push_back({ 3, 1, 0, 0, 0, 1, 0, 0, 0 });
  prims.push_back({ 4, 0, 1, 0, 0, 1, 0, 0, 0 });
  prims.push_back({ 5, 1, 0, 1, 0, 0, 0, 0, 0 });
  prims.push_back({ 6, 0, 1, 1, 0, 0, 0, 0, 0 });
  prims.push_back({ 7, 0, 0, 1, 0, 0, 0, 0, 0 });
  prims.push_back({ 8, 1, 1, 1, 1, 0, 0, 0, 0 });
  prims.push_back({ 9, 1, 1, 1, 2, 0, 0, 0, 0 });
  prims.push_back({ 10, 1, 1, 0, 1, 0, 0, 0, 0 });
  prims.push_back({ 11, 1, 1, 0, 2, 0, 0, 0, 0 });
  prims.push_back({ 12, 0, 0, 0, 0, 0, 1, 0, 0 });
  prims.push_back({ 13, 1, 0, 0, 0, 0, 1, 0, 0 });
  prims.push_back({ 14, 0, 1, 0, 0, 0, 1, 0, 0 });
  prims.push_back({ 15, 0, 0, 0, 0, 0, 0, 1, 0 });
  prims.push_back({ 16, 0, 0, 0, 0, 0, 0, 0, 1 });
  prims.push_back({ 17, 1, 0, 0, 0, 0, 0, 0, 1 });
  prims.push_back({ 18, 0, 1, 0, 0, 0, 0, 0, 1 });
  prims.push_back({ 19, 1, 1, 0, 1, 0, 0, 0, 1 });
  prims.push_back({ 20, 1, 1, 0, 2, 0, 0, 0, 1 });
  prims.push_back({ 100, 0, 0, 0, 0, 0, 0, 0, 1 });
  prims.push_back({ 101, 0, 0, 0, 0, 0, 0, 0, 1 });

  std::printf("=== C++20 station_beam1636 | seed=%.3fms | startTick=%d (s=%.0fm -> %.0fm) | %zu gates | gateW=%d innerW=%d chunk=%dt donors=%zu ===\n",
    seed.exactMs, startTick, s0, L2, gates.size(), gateWidth, innerWidth, chunkTicks, extras.size());
  std::fflush(stdout);

  std::vector<GateNode> gateFront;
  gateFront.push_back({ startCkpt, startTick * 8.0, true, startTick, {} });

  auto t0 = std::chrono::steady_clock::now();
  uint64_t totalEvals = 0;

  for (size_t gi = 0; gi < gates.size() && !gateFront.empty(); ++gi) {
    const float gTarget = gates[gi];
    const bool isFinal = (gi + 1 == gates.size());
    const double refGateMs = isFinal ? seed.exactMs : seed.exactTimeAtS(gTarget);
    const int refGateT = isFinal ? ((int)seed.states.size() - 1) : seed.tickAtS(gTarget);
    const KartState& refGateSt = seed.states[refGateT];
    const float refGateSpd = std::hypot(refGateSt.vel.x, refGateSt.vel.z) * 3.6f;

    // Inner frontier initialized from gateFront!
    struct InnerFront {
      KartState st;
      bool isRef;
      int refTick; // exact seed tick for isRef nodes
      float score;
      float lat, slipDeg;
      int hdgBin;
    };
    struct InnerCand {
      KartState st;
      int parentIdx;
      bool isRef;
      int refTick;
      float score;
      float lat, slipDeg;
      int hdgBin;
      TickVec cEdges;
    };
    struct CrossCand {
      KartState st;
      double exactCrossMs;
      bool isRef;
      int refTick;
      int rootIdx;
      TickVec innerSeg;
    };

    std::vector<InnerFront> inFront;
    inFront.reserve(gateFront.size());
    for (const auto& gn : gateFront) {
      inFront.push_back({ gn.st, gn.isRef, gn.refTick, 0.f, 0.f, 0.f, 0 });
    }

    std::vector<InnerHistory> inHist;
    std::vector<CrossCand> crossed;

    // Estimate max steps to cross gTarget (generous margin for hairpins!)
    float prevGateS = (gi == 0) ? s0 : gates[gi - 1];
    int maxInSteps = std::max(35, (int)((gTarget - prevGateS) / (0.35f * chunkTicks)) + 25);
    double bestCrossSoFar = 1e9;

    for (int step = 0; step < maxInSteps && !inFront.empty(); ++step) {
      std::vector<std::vector<InnerCand>> tExp(nThreads);
      std::vector<std::vector<CrossCand>> tCr(nThreads);
      std::vector<uint64_t> tEv(nThreads, 0);

      std::vector<std::thread> ths;
      for (int ti = 0; ti < nThreads; ++ti) {
        ths.emplace_back([&, ti]() {
          auto& locExp = tExp[ti];
          auto& locCr = tCr[ti];
          locExp.reserve((inFront.size() / nThreads + 2) * prims.size());
          for (int ni = ti; ni < (int)inFront.size(); ni += nThreads) {
            const auto& node = inFront[ni];
            // Early prune if already way slower than best gate crossing!
            if (!node.isRef && crossed.size() >= (size_t)gateWidth && (double)node.st.elapsedMs > bestCrossSoFar + 180.0) continue;

            int nodeSl = Sim1636::nitroCount(node.st);
            for (int pi = 0; pi < (int)prims.size(); ++pi) {
              const auto& pr = prims[pi];
              if (pr.nitro && (nodeSl <= 0 || node.st.physicsState == 3 || node.st.physicsState == 10)) continue;
              // Never pollute the beam by burning EX above 225 km/h (EX gives 2x thrust below 200 km/h!)
              if (pr.ex && (node.st.instantGauge < sim.tun.instAccelGaugeMinUsable || node.st.instantAccelerationActive || node.st.cachedDisplaySpeedKmh > 225.f)) continue;
              if (pr.forceSb && pr.kind < 100 && !(node.st.driftLifecycleB50 > 0.f && (node.st.physicsState == 3 || node.st.physicsState == 10 || (node.st.physicsState == 2 && node.st.driftLifecycleB44 < 0.35f)))) continue;
              if (pr.kind == 205 && !(node.st.driftLifecycleB50 > 0.f && (node.st.physicsState != 2 || node.st.driftLifecycleB44 < 0.35f))) continue;
              if (pr.kind >= 100 && pr.kind < 200) {
                float absR = std::fabs(node.st.localRightSpeed) / std::max(5.f, std::fabs(node.st.localForwardSpeed));
                if (absR < 0.15f && !node.st.drifting) continue;
              }

              KartState s = node.st;
              int hc0 = s.hardCrashes;
              float prevP = s.progress;
              bool crashed = false, didCross = false;
              TickVec cEdges;
              cEdges.reserve(chunkTicks);

              int donorT = -1;
              const TracedDonor* donorPtr = nullptr;
              if (pr.kind == -1) {
                donorPtr = &seed;
                donorT = node.isRef ? node.refTick : seed.tickAtS(node.st.progress);
              } else if (pr.kind >= 200) {
                donorPtr = &seed;
                int baseT = node.isRef ? node.refTick : seed.tickAtS(node.st.progress);
                if (pr.kind == 200) donorT = std::max(0, baseT - 1);
                else if (pr.kind == 201) donorT = std::min((int)seed.ticks.size() - 1, baseT + 1);
                else donorT = baseT;
              } else if (pr.kind <= -2) {
                donorPtr = &extras[-2 - pr.kind];
                donorT = donorPtr->tickAtS(node.st.progress);
              }

              int endRefTick = node.refTick;
              for (int k = 0; k < chunkTicks; ++k) {
                std::vector<EdgeEvent> ev;
                if (donorPtr) {
                  int dt = donorT + k;
                  if (k == 0 && !(pr.kind == -1 && node.isRef) && dt < (int)donorPtr->preAccs.size()) {
                    appendReconcile(s, donorPtr->preAccs[dt], ev);
                  }
                  if (dt >= 0 && dt < (int)donorPtr->ticks.size()) {
                    ev.insert(ev.end(), donorPtr->ticks[dt].begin(), donorPtr->ticks[dt].end());
                  }
                  // Apply SEED-PLUS-DELTA feedback steering/boost overrides on top of seed's drift/boost/EX chords!
                  if (pr.kind == 202 && k == 0) { // nudge Left
                    ev.push_back({ 1, 0 }); ev.push_back({ 0, 1 });
                  } else if (pr.kind == 203 && k == 0) { // nudge Right
                    ev.push_back({ 0, 0 }); ev.push_back({ 1, 1 });
                  } else if (pr.kind == 204 && k == 0) { // straighten
                    ev.push_back({ 0, 0 }); ev.push_back({ 1, 0 });
                  } else if (pr.kind == 205 && s.driftLifecycleB50 > 0.f) { // upgrade to st=2!
                    ev.push_back({ 2, 1 });
                  }
                } else if (pr.kind == 100 || pr.kind == 101) {
                  if (s.forwardSource == 0) ev.push_back({ 2, 1 });
                  float fwd = std::max(5.f, std::fabs(s.localForwardSpeed));
                  float signedRatio = (pr.kind == 100) ? (-s.localRightSpeed / fwd) : (s.localRightSpeed / fwd);
                  bool wantD = (signedRatio < 0.90f);
                  if (s.rawDriftHeld != wantD) ev.push_back({ 4, (uint8_t)(wantD ? 1 : 0) });
                  bool wantL = false, wantR = false;
                  float targetR = (s.physicsState == 2 && s.driftLifecycleB44 < 0.14f && s.driftLifecycleB50 <= 0.f) ? 1.15f : 1.24f;
                  if (signedRatio < targetR) { if (pr.kind == 100) wantL = true; else wantR = true; }
                  else if (signedRatio > targetR + 0.08f) { if (pr.kind == 100) wantR = true; else wantL = true; }
                  if (s.leftHeld != wantL) ev.push_back({ 0, (uint8_t)(wantL ? 1 : 0) });
                  if (s.rightHeld != wantR) ev.push_back({ 1, (uint8_t)(wantR ? 1 : 0) });
                  if (s.driftLifecycleB50 > 0.f && (s.physicsState != 2 || s.driftLifecycleB44 < 0.30f)) ev.push_back({ 2, 1 });
                } else {
                  if (s.forwardSource == 0) ev.push_back({ 2, 1 });
                  bool wantL = pr.L && (!pr.half || k == 0);
                  bool wantR = pr.R && (!pr.half || k == 0);
                  bool wantD = pr.D != 0;
                  if (s.rawDriftHeld != wantD) ev.push_back({ 4, (uint8_t)(wantD ? 1 : 0) });
                  if (pr.ov == 1) { if (!s.rightHeld) { ev.push_back({ 1, 1 }); ev.push_back({ 0, 1 }); } else if (!s.leftHeld || s.rawSteer <= 0) ev.push_back({ 0, 1 }); }
                  else if (pr.ov == 2) { if (!s.leftHeld) { ev.push_back({ 0, 1 }); ev.push_back({ 1, 1 }); } else if (!s.rightHeld || s.rawSteer >= 0) ev.push_back({ 1, 1 }); }
                  else { if (s.leftHeld != wantL) ev.push_back({ 0, (uint8_t)(wantL ? 1 : 0) }); if (s.rightHeld != wantR) ev.push_back({ 1, (uint8_t)(wantR ? 1 : 0) }); }
                  if (s.driftLifecycleB50 > 0.f && (pr.forceSb || s.physicsState == 0 || (s.physicsState == 2 && s.driftLifecycleB44 < 0.08f))) ev.push_back({ 2, 1 });
                  if (s.dualBoosterMode == 1 || s.dualBoosterMode == 2) { ev.push_back({ 5, 1 }); ev.push_back({ 5, 0 }); }
                  else if (pr.nitro && k == 0 && Sim1636::nitroCount(s) > 0 && s.physicsState != 3 && s.physicsState != 10) { ev.push_back({ 5, 1 }); ev.push_back({ 5, 0 }); }
                  if (pr.ex && k == 0 && s.instantGauge >= sim.tun.instAccelGaugeMinUsable && !s.instantAccelerationActive) { ev.push_back({ 8, 1 }); ev.push_back({ 8, 0 }); }
                }
                sim.stepTick(s, ev.empty() ? nullptr : ev.data(), (int)ev.size());
                cEdges.push_back(std::move(ev));
                endRefTick++;
                if (s.hardCrashes > hc0) { crashed = true; break; }
                if (isFinal ? s.finished : (s.progress >= gTarget)) {
                  double cMs = isFinal
                    ? computeExactFinishMs(s, prevP, L2)
                    : ((double)s.elapsedMs - ((s.progress - gTarget) / std::max(0.01f, s.progress - prevP)) * 8.0);
                  bool cRef = node.isRef && (pr.kind == -1);
                  int rootIdx = 0;
                  TickVec seg = traceInner(inHist, step - 1, ni, cEdges, rootIdx);
                  locCr.push_back({ s, cMs, cRef, endRefTick, rootIdx, std::move(seg) });
                  didCross = true;
                  break;
                }
                prevP = s.progress;
              }
              tEv[ti]++;
              if (crashed || didCross) continue;

              // Inner gate score: TIME-NORMALIZED progress (= distance - 0.078 * elapsedMs -> directly rewards being ahead of clock!)
              const auto& gNow = guideAt(s.progress);
              const auto& gA1 = guideAt(std::min(L2, s.progress + 35.f));
              const auto& gA2 = guideAt(std::min(L2, s.progress + 100.f));
              float spd = std::hypot(s.vel.x, s.vel.z), spdKmh = spd * 3.6f;
              float vx = spd > 0.1f ? s.vel.x / spd : s.forward.x, vz = spd > 0.1f ? s.vel.z / spd : s.forward.z;
              float rx = -gNow.tz, rz = gNow.tx;
              float lat = (s.pos.x - gNow.x) * rx + (s.pos.z - gNow.z) * rz;
              float alNow = vx * gNow.tx + vz * gNow.tz, al1 = vx * gA1.tx + vz * gA1.tz, al2 = vx * gA2.tx + vz * gA2.tz;
              float cross = s.forward.x * gA2.tz - s.forward.z * gA2.tx;
              int hdgBin = cross < -0.35f ? -2 : cross < -0.10f ? -1 : cross > 0.35f ? 2 : cross > 0.10f ? 1 : 0;
              float geom = alNow * 3.f + al1 * 10.f + al2 * 10.f;
              if (std::fabs(lat) > 10.f) geom -= (std::fabs(lat) - 10.f) * 3.f;
              float slipDeg = std::atan2(s.localRightSpeed, std::max(1.f, s.localForwardSpeed)) * 57.29578f;
              float remM = std::max(0.f, L2 - s.progress);
              float nitroTot = Sim1636::nitroCount(s) + (s.committedGauge + s.pendingGauge) / sim.tun.driftMaxGauge;
              float usefulN = std::min(nitroTot, std::max(0.5f, remM / 420.f));
              float exRatio = s.instantGauge / sim.tun.instAccelGaugeLength;
              float usefulEx = std::min(exRatio, remM / 550.f);
              float boostQ = (s.physicsState == 2 ? 2.2f : s.physicsState == 10 ? 1.0f : s.physicsState == 3 ? 0.6f : 0.f)
                           + (s.oneSubstepDrift ? 1.2f : 0.f);
              // Time-adjusted spatial lead relative to seed clock at s.progress!
              double refMsAtS = seed.exactTimeAtS(s.progress);
              float timeLeadMs = (float)(refMsAtS - (double)s.elapsedMs);
              float score = timeLeadMs * 0.25f + (s.progress - prevGateS) * 0.45f + spdKmh * 0.06f + geom + boostQ + usefulN * 3.5f + usefulEx * 24.f;

              bool cRef = node.isRef && (pr.kind == -1);
              locExp.push_back({ s, ni, cRef, endRefTick, score, lat, slipDeg, hdgBin, std::move(cEdges) });
            }
          }
        });
      }
      for (auto& th : ths) th.join();

      std::vector<InnerCand> allC;
      for (int ti = 0; ti < nThreads; ++ti) {
        totalEvals += tEv[ti];
        for (auto& cr : tCr[ti]) {
          if (cr.exactCrossMs < bestCrossSoFar) bestCrossSoFar = cr.exactCrossMs;
          crossed.push_back(std::move(cr));
        }
        allC.insert(allC.end(), std::make_move_iterator(tExp[ti].begin()), std::make_move_iterator(tExp[ti].end()));
      }
      if (allC.empty()) break;

      // Stop inner gate once we have plenty of crossings AND REF has crossed (or all remaining are way behind)
      bool refCrossed = false;
      for (const auto& cr : crossed) if (cr.isRef) { refCrossed = true; break; }
      if (refCrossed && crossed.size() >= (size_t)gateWidth * 4 && step > 10) {
        // Check if any remaining node can plausibly beat bestCrossSoFar + 60ms
        bool anyClose = false;
        for (const auto& c : allC) {
          double estCross = (double)c.st.elapsedMs + std::max(0.f, gTarget - c.st.progress) / 0.088;
          if (estCross < bestCrossSoFar + 90.0) { anyClose = true; break; }
        }
        if (!anyClose) break;
      }

      std::sort(allC.begin(), allC.end(), [](const InnerCand& a, const InnerCand& b) { return a.score > b.score; });

      auto stateKey = [](const InnerCand& c) -> uint64_t {
        uint64_t k = c.st.drifting ? 1ULL : 0ULL;
        k = k * 1000003ULL + (uint64_t)(int64_t)std::llround(c.st.pos.x * 16.f);
        k = k * 1000003ULL + (uint64_t)(int64_t)std::llround(c.st.pos.z * 16.f);
        k = k * 1000003ULL + (uint64_t)(int64_t)std::llround(std::atan2(c.st.forward.x, c.st.forward.z) * 50.f);
        k = k * 1000003ULL + (uint64_t)(int64_t)std::llround(c.st.cachedDisplaySpeedKmh);
        k = k * 31ULL + (uint64_t)c.st.physicsState;
        k = k * 7ULL + (uint64_t)Sim1636::nitroCount(c.st);
        return k;
      };

      std::vector<int> chosen;
      chosen.reserve(innerWidth);
      std::unordered_set<uint64_t> seen;
      std::unordered_map<uint64_t, int> binCnt;
      int maxPerBin = std::max(2, (innerWidth + 139) / 140);

      // Always preserve exact REF anchor!
      for (int i = 0; i < (int)allC.size(); ++i) {
        if (allC[i].isRef) { chosen.push_back(i); seen.insert(stateKey(allC[i])); break; }
      }
      // Preserve diverse niches across (oneSub, st2, dr, slipB, latB, hdgBin, sl, exB)
      for (int i = 0; i < (int)allC.size() && (int)chosen.size() < innerWidth; ++i) {
        uint64_t sk = stateKey(allC[i]);
        if (seen.count(sk)) continue;
        int latB = std::clamp((int)std::lround(allC[i].lat / 2.2f), -4, 4) + 5;
        int slipB = std::clamp((int)std::lround(allC[i].slipDeg / 22.f), -4, 4) + 5;
        int exB = std::clamp((int)(allC[i].st.instantGauge / 140.f), 0, 5);
        uint64_t bk = ((uint64_t)(allC[i].st.oneSubstepDrift ? 1 : 0) << 24) |
                      ((uint64_t)(allC[i].st.physicsState == 2 ? 1 : 0) << 23) |
                      ((uint64_t)(allC[i].st.drifting ? 1 : 0) << 22) |
                      ((uint64_t)exB << 19) | ((uint64_t)slipB << 14) | ((uint64_t)latB << 9) |
                      ((uint64_t)(allC[i].hdgBin + 2) << 5) | (uint64_t)Sim1636::nitroCount(allC[i].st);
        if (binCnt[bk] < maxPerBin) { binCnt[bk]++; seen.insert(sk); chosen.push_back(i); }
      }
      for (int i = 0; i < (int)allC.size() && (int)chosen.size() < innerWidth; ++i) {
        if (seen.insert(stateKey(allC[i])).second) chosen.push_back(i);
      }

      InnerHistory ih;
      ih.parentIdx.resize(chosen.size());
      ih.chunkEdges.resize(chosen.size());
      std::vector<InnerFront> nextIn;
      nextIn.reserve(chosen.size());
      for (size_t ci = 0; ci < chosen.size(); ++ci) {
        auto& c = allC[chosen[ci]];
        ih.parentIdx[ci] = c.parentIdx;
        ih.chunkEdges[ci] = std::move(c.cEdges);
        nextIn.push_back({ c.st, c.isRef, c.refTick, c.score, c.lat, c.slipDeg, c.hdgBin });
      }
      inHist.push_back(std::move(ih));
      inFront = std::move(nextIn);
    }

    // =========================================================================
    // GATE SELECTION: Rank ALL crossings at EXACT station gTarget by TRUE arrival time + resources!
    // =========================================================================
    if (crossed.empty()) {
      std::printf("  [Gate %2zu/%zu s=%.0fm] EMPTY! Stopping.\n", gi + 1, gates.size(), gTarget);
      break;
    }

    const auto& gPt = guideAt(gTarget);
    float rx = -gPt.tz, rz = gPt.tx;
    float remAfterGate = std::max(0.f, L2 - gTarget);

    auto gateRankMs = [&](const CrossCand& c) -> double {
      if (isFinal) return c.exactCrossMs;
      float spdKmh = std::hypot(c.st.vel.x, c.st.vel.z) * 3.6f;
      int sl = Sim1636::nitroCount(c.st);
      float nitroTot = sl + (c.st.committedGauge + c.st.pendingGauge) / sim.tun.driftMaxGauge;
      float usefulN = std::min(nitroTot, std::max(0.5f, remAfterGate / 420.f));
      float exRatio = c.st.instantGauge / sim.tun.instAccelGaugeLength;
      float usefulEx = std::min(exRatio, remAfterGate / 550.f);
      // Effective arrival time adjusted for speed energy & nitro/EX reserves (EX at <200km/h is worth ~150ms!)
      return c.exactCrossMs - (spdKmh - refGateSpd) * 0.55 - usefulN * 22.0 - usefulEx * 155.0
             - (c.st.physicsState == 2 ? 6.0 : c.st.physicsState == 10 ? 3.0 : 0.0);
    };

    std::sort(crossed.begin(), crossed.end(), [&](const CrossCand& a, const CrossCand& b) {
      return gateRankMs(a) < gateRankMs(b);
    });

    std::vector<GateNode> nextGate;
    nextGate.reserve(gateWidth);
    std::unordered_set<uint64_t> seenG;
    std::unordered_map<uint64_t, int> gBinCnt;
    int maxPerGBin = std::max(2, (gateWidth + 59) / 60);

    auto gStateKey = [](const CrossCand& c) -> uint64_t {
      uint64_t k = (uint64_t)(int64_t)std::llround(c.exactCrossMs * 4.0);
      k = k * 1000003ULL + (uint64_t)(int64_t)std::llround(c.st.pos.x * 10.f);
      k = k * 1000003ULL + (uint64_t)(int64_t)std::llround(c.st.pos.z * 10.f);
      k = k * 1000003ULL + (uint64_t)(int64_t)std::llround(c.st.cachedDisplaySpeedKmh);
      k = k * 31ULL + (uint64_t)c.st.physicsState;
      k = k * 7ULL + (uint64_t)Sim1636::nitroCount(c.st);
      return k;
    };

    auto pushGate = [&](const CrossCand& c) {
      GateNode gn;
      gn.st = c.st;
      gn.exactCrossMs = c.exactCrossMs;
      gn.isRef = c.isRef;
      gn.refTick = c.refTick;
      gn.seg = gateFront[c.rootIdx].seg;
      gn.seg.insert(gn.seg.end(), c.innerSeg.begin(), c.innerSeg.end());
      nextGate.push_back(std::move(gn));
    };

    // 1) Always preserve exact REF anchor!
    for (const auto& c : crossed) {
      if (c.isRef) { seenG.insert(gStateKey(c)); pushGate(c); break; }
    }
    // 2) Preserve top 25 raw fastest arrival-time nodes (pure time leaders!)
    std::vector<int> byRawTime(crossed.size());
    for (int i = 0; i < (int)crossed.size(); ++i) byRawTime[i] = i;
    std::partial_sort(byRawTime.begin(), byRawTime.begin() + std::min((int)crossed.size(), 60), byRawTime.end(),
      [&](int a, int b) { return crossed[a].exactCrossMs < crossed[b].exactCrossMs; });
    for (int idx : byRawTime) {
      if ((int)nextGate.size() >= 26) break;
      if (seenG.insert(gStateKey(crossed[idx])).second) pushGate(crossed[idx]);
    }
    // 3) Pareto-diverse gate survivors across (sl, exBucket, latB, spdB, st2/dr)!
    for (const auto& c : crossed) {
      if ((int)nextGate.size() >= gateWidth) break;
      uint64_t sk = gStateKey(c);
      if (seenG.count(sk)) continue;
      float lat = (c.st.pos.x - gPt.x) * rx + (c.st.pos.z - gPt.z) * rz;
      int latB = std::clamp((int)std::lround(lat / 2.5f), -3, 3) + 4;
      int spdB = std::clamp((int)std::lround(c.st.cachedDisplaySpeedKmh / 15.f), 0, 24);
      int exB = std::clamp((int)(c.st.instantGauge / 70.f), 0, 10);
      int sl = Sim1636::nitroCount(c.st);
      uint64_t bk = ((uint64_t)sl << 20) | ((uint64_t)exB << 15) | ((uint64_t)latB << 10) |
                    ((uint64_t)spdB << 3) | ((uint64_t)(c.st.physicsState == 2 ? 1 : 0) << 1) | (uint64_t)(c.st.drifting ? 1 : 0);
      if (gBinCnt[bk] < maxPerGBin) { gBinCnt[bk]++; seenG.insert(sk); pushGate(c); }
    }
    for (const auto& c : crossed) {
      if ((int)nextGate.size() >= gateWidth) break;
      if (seenG.insert(gStateKey(c)).second) pushGate(c);
    }

    double bestRawDt = crossed[byRawTime[0]].exactCrossMs - refGateMs;
    const auto& topG = crossed[0];
    double elNow = std::chrono::duration<double>(std::chrono::steady_clock::now() - t0).count();
    std::printf("  [Gate %2zu/%zu s=%6.0fm %5.1fs] cross=%5zu -> kept=%3zu | rawBest Δt=%+6.1fms | rankBest Δt=%+6.1fms spd=%5.1f sl=%d ex=%3.0f%% st=%2d | evals=%llu\n",
      gi + 1, gates.size(), gTarget, elNow, crossed.size(), nextGate.size(),
      bestRawDt, topG.exactCrossMs - refGateMs,
      std::hypot(topG.st.vel.x, topG.st.vel.z) * 3.6f, Sim1636::nitroCount(topG.st),
      topG.st.instantGauge / 7.f, topG.st.physicsState, (unsigned long long)totalEvals);
    std::fflush(stdout);

    gateFront = std::move(nextGate);
  }

  // Final report & save!
  double elTot = std::chrono::duration<double>(std::chrono::steady_clock::now() - t0).count();
  std::sort(gateFront.begin(), gateFront.end(), [](const GateNode& a, const GateNode& b) {
    return a.exactCrossMs < b.exactCrossMs;
  });
  std::printf("\n=== station_beam1636 DONE in %.1fs | %llu evals (%.0f/s) | %zu final finishers ===\n",
    elTot, (unsigned long long)totalEvals, totalEvals / std::max(0.1, elTot), gateFront.size());
  for (size_t i = 0; i < std::min<size_t>(10, gateFront.size()); ++i) {
    const auto& f = gateFront[i];
    std::printf("  🏁 #%zu %s: exact=%.3fms (fin=%d, Δseed=%+.3fms, ΔWR00=%+.3fms, endSpd=%.1f, endSl=%d, cr=%d)\n",
      i + 1, f.isRef ? "REF" : "NEW", f.exactCrossMs, f.st.finishMs,
      f.exactCrossMs - seed.exactMs, f.exactCrossMs - 90983.610,
      std::hypot(f.st.vel.x, f.st.vel.z) * 3.6f, Sim1636::nitroCount(f.st), f.st.chargerGrazes);
  }
  if (!gateFront.empty() && gateFront[0].exactCrossMs < seed.exactMs - 0.010) {
    TickVec full(seed.ticks.begin(), seed.ticks.begin() + startTick);
    full.insert(full.end(), gateFront[0].seg.begin(), gateFront[0].seg.end());
    saveTicksJson(outPath.c_str(), full, gateFront[0].exactCrossMs, gateFront[0].st.finishMs);
    std::printf("\n💾 SAVED STATION-BEAM BREAKTHROUGH: %s (exact=%.3fms, fin=%d, ΔWR00=%+.3fms)!\n",
      outPath.c_str(), gateFront[0].exactCrossMs, gateFront[0].st.finishMs, gateFront[0].exactCrossMs - 90983.610);
  }
  return 0;
}
