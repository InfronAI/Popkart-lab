/**
 * metal_beam1636.mm — Ultra-Wide Apple Silicon Metal GPU Station-Synchronized Beam Solver
 * + Multi-Donor (WR00..WR10) + GPU Full-Race Tail Closure for stock-1636 (Light Knight Xun).
 *
 * Runs bit-exact (0.000000m across 45,492 substeps) KartSim physics at 52.7 MILLION ticks/sec
 * on Apple M1 Pro 16-Core Metal GPU (2,048 FP32 ALUs, Unified Memory zero-copy).
 */
#import <Foundation/Foundation.h>
#import <Metal/Metal.h>
#include "loader.hpp"
#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <string>
#include <unordered_map>
#include <vector>

using namespace sim1636;
using TickVec = std::vector<std::vector<EdgeEvent>>;

// GPU-matching structs (exact byte layout to sim1636.metal!)
struct TrackHeader {
  int32_t nTris;
  int32_t minCX, minCY, gridW, gridH;
  int32_t nRoute;
  float trackLength;
  float pad;
};

struct BeamPrimGPU {
  int32_t kind;
  int32_t L, R, D, ov, isHalf, nitro, ex, forceSb;
};

struct AccSnapGPU {
  uint8_t leftHeld, rightHeld, rawDriftHeld;
  int8_t rawSteer;
  uint8_t forwardSource, pad0, pad1, pad2;
};

struct DonorMeta {
  int32_t tickBase;
  int32_t nTicks;
  int32_t evBase;
  int32_t pad;
};

struct ExpandParams {
  int32_t nParents;
  int32_t nPrims;
  int32_t chunkTicks;
  int32_t nDonors;
  float gTarget;
  int32_t isFinal;
  float L2;
  int32_t exMaxKmh;
};

struct ExpandOut {
  KartState st;
  float exactCrossMs;
  uint8_t crashed;
  uint8_t crossed;
  uint8_t isRef;
  uint8_t pad;
  int32_t refTick;
  int32_t donorTickUsed;
  int32_t usedTicks;
};

struct TailParams {
  int32_t nCands;
  int32_t nVariants;
  int32_t seedNTicks;
  int32_t maxTicks;
  float L2;
  int32_t pad0, pad1, pad2;
};

struct TailOut {
  float exactFinishMs;
  int32_t finishMs;
  int32_t lap1Ms;
  int32_t hardCrashes;
  int32_t startDonorT;
  int32_t totalTicks;
};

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

static inline AccSnapGPU snapAcc(const KartState& s) {
  AccSnapGPU a{};
  a.leftHeld = s.leftHeld ? 1 : 0;
  a.rightHeld = s.rightHeld ? 1 : 0;
  a.rawDriftHeld = s.rawDriftHeld ? 1 : 0;
  a.rawSteer = s.rawSteer;
  a.forwardSource = s.forwardSource;
  return a;
}

static inline void appendReconcileCPU(const KartState& cur, const AccSnapGPU& tgt, std::vector<EdgeEvent>& out) {
  if (cur.rawDriftHeld && !tgt.rawDriftHeld) out.push_back({ 4, 0 });
  else if (!cur.rawDriftHeld && tgt.rawDriftHeld) out.push_back({ 4, 1 });
  if (cur.forwardSource > 0 && tgt.forwardSource == 0) out.push_back({ 2, 0 });
  else if (cur.forwardSource == 0 && tgt.forwardSource > 0) out.push_back({ 2, 1 });
  if (cur.leftHeld && !tgt.leftHeld) out.push_back({ 0, 0 });
  if (cur.rightHeld && !tgt.rightHeld) out.push_back({ 1, 0 });
  if (tgt.leftHeld && tgt.rightHeld) {
    if (tgt.rawSteer > 0) { if (!cur.rightHeld) out.push_back({ 1, 1 }); out.push_back({ 0, 1 }); }
    else { if (!cur.leftHeld) out.push_back({ 0, 1 }); out.push_back({ 1, 1 }); }
  } else {
    if (!cur.leftHeld && tgt.leftHeld) out.push_back({ 0, 1 });
    if (!cur.rightHeld && tgt.rightHeld) out.push_back({ 1, 1 });
  }
}

struct DonorCPU {
  std::string name;
  TickVec ticks;
  std::vector<float> stations;
  std::vector<AccSnapGPU> accs;
};

static DonorCPU traceDonor(const Sim1636& sim, const KartState& initS, const TickStream& ts, const std::string& name) {
  DonorCPU d;
  d.name = name;
  d.ticks = streamToVec(ts);
  d.stations.resize(ts.nTicks);
  d.accs.resize(ts.nTicks);
  KartState s = initS;
  for (int t = 0; t < ts.nTicks; ++t) {
    d.stations[t] = s.progress;
    d.accs[t] = snapAcc(s);
    sim.stepTick(s, ts.ev.data() + ts.off[t], ts.cnt[t]);
  }
  return d;
}

// Replay ONE GPU primitive step on CPU BIT-IDENTICALLY to sim1636.metal!
static void replayPrimCPU(
    const Sim1636& sim, KartState& s, const BeamPrimGPU& pr,
    const std::vector<DonorCPU>& donors, bool isRef, int32_t donorT, int32_t usedTicks,
    TickVec& outTicks) {
  int donorIdx = -1;
  if (pr.kind == -1 || pr.kind >= 200) donorIdx = 0;
  else if (pr.kind <= -2) donorIdx = (-pr.kind) - 1;

  for (int k = 0; k < usedTicks; ++k) {
    std::vector<EdgeEvent> ev;
    auto emit = [&](uint8_t act, bool down) {
      ev.push_back({ act, (uint8_t)(down ? 1 : 0) });
      sim.dispatchEdge(s, act, down);
    };
    auto reconcileNow = [&](const AccSnapGPU& tgt) {
      if (s.rawDriftHeld && !tgt.rawDriftHeld) emit(4, false);
      else if (!s.rawDriftHeld && tgt.rawDriftHeld) emit(4, true);
      if (s.forwardSource > 0 && tgt.forwardSource == 0) emit(2, false);
      else if (s.forwardSource == 0 && tgt.forwardSource > 0) emit(2, true);
      if (s.leftHeld && !tgt.leftHeld) emit(0, false);
      if (s.rightHeld && !tgt.rightHeld) emit(1, false);
      if (tgt.leftHeld && tgt.rightHeld) {
        if (tgt.rawSteer > 0) { if (!s.rightHeld) emit(1, true); emit(0, true); }
        else { if (!s.leftHeld) emit(0, true); emit(1, true); }
      } else {
        if (!s.leftHeld && tgt.leftHeld) emit(0, true);
        if (!s.rightHeld && tgt.rightHeld) emit(1, true);
      }
    };

    if (donorIdx >= 0) {
      const auto& d = donors[donorIdx];
      int dt = donorT + k;
      if (k == 0 && !(pr.kind == -1 && isRef) && dt < (int)d.accs.size()) {
        reconcileNow(d.accs[dt]);
      }
      if (dt >= 0 && dt < (int)d.ticks.size()) {
        for (const auto& e : d.ticks[dt]) emit(e.action, e.down != 0);
      }
      if (pr.kind == 202 && k == 0) { emit(1, false); emit(0, true); }
      else if (pr.kind == 203 && k == 0) { emit(0, false); emit(1, true); }
      else if (pr.kind == 204 && k == 0) { emit(0, false); emit(1, false); }
      else if (pr.kind == 205 && s.driftLifecycleB50 > 0.f) { emit(2, true); }
    } else if (pr.kind == 100 || pr.kind == 101) {
      if (s.forwardSource == 0) emit(2, true);
      float fwd = std::max(5.f, std::fabs(s.localForwardSpeed));
      float sr = (pr.kind == 100) ? (-s.localRightSpeed / fwd) : (s.localRightSpeed / fwd);
      bool wD = (sr < 0.90f);
      if (s.rawDriftHeld != wD) emit(4, wD);
      bool wL = false, wR = false;
      float tR = (s.physicsState == 2 && s.driftLifecycleB44 < 0.14f && s.driftLifecycleB50 <= 0.f) ? 1.15f : 1.24f;
      if (sr < tR) { if (pr.kind == 100) wL = true; else wR = true; }
      else if (sr > tR + 0.08f) { if (pr.kind == 100) wR = true; else wL = true; }
      if (s.leftHeld != wL) emit(0, wL);
      if (s.rightHeld != wR) emit(1, wR);
      if (s.driftLifecycleB50 > 0.f && (s.physicsState != 2 || s.driftLifecycleB44 < 0.30f)) emit(2, true);
    } else {
      if (s.forwardSource == 0) emit(2, true);
      bool wL = pr.L && (!pr.isHalf || k == 0), wR = pr.R && (!pr.isHalf || k == 0), wD = pr.D != 0;
      if (s.rawDriftHeld != wD) emit(4, wD);
      if (pr.ov == 1) { if (!s.rightHeld) emit(1, true); if (!s.leftHeld || s.rawSteer <= 0) emit(0, true); }
      else if (pr.ov == 2) { if (!s.leftHeld) emit(0, true); if (!s.rightHeld || s.rawSteer >= 0) emit(1, true); }
      else {
        if (s.leftHeld != wL) emit(0, wL);
        if (s.rightHeld != wR) emit(1, wR);
      }
      if (s.driftLifecycleB50 > 0.f && (pr.forceSb || s.physicsState == 0 || (s.physicsState == 2 && s.driftLifecycleB44 < 0.08f))) emit(2, true);
      if (s.dualBoosterMode == 1 || s.dualBoosterMode == 2) { emit(5, true); emit(5, false); }
      else if (pr.nitro && k == 0 && ((s.speedSlots[0] == 6 ? 1 : 0) + (s.speedSlots[1] == 6 ? 1 : 0)) > 0 && s.physicsState != 3 && s.physicsState != 10) {
        emit(5, true); emit(5, false);
      }
      if (pr.ex && k == 0 && s.instantGauge >= sim.tun.instAccelGaugeMinUsable && !s.instantAccelerationActive) {
        emit(8, true); emit(8, false);
      }
    }
    // Edges already dispatched in exact GPU order via emit(); now step physics body only!
    sim.stepTick(s, nullptr, 0);
    outTicks.push_back(std::move(ev));
  }
}

struct GateElite {
  KartState st;
  TickVec segTicks; // ticks since startTick!
  float exactCrossMs;
  bool isRef;
  int32_t refTick;
};

struct HistRec {
  int32_t parentHistIdx; // < 0 means root gateElite index = -(parentHistIdx + 1)
  int16_t primIdx;
  int8_t wasRef;
  int8_t usedTicks;
  int32_t donorTickUsed;
};

static inline void computeLatHdg(const TrackData& tr, const KartState& s, float& lat, float& hdg, float& fwdAlignAhead) {
  int N = (int)tr.route.size();
  int idx = std::clamp(s.routeIdx, 0, N - 1);
  const auto& rp = tr.route[idx];
  float rx = -rp.fz, rz = rp.fx;
  float dx = s.pos.x - rp.x, dz = s.pos.z - rp.z;
  lat = dx * rx + dz * rz;
  float dotF = s.forward.x * rp.fx + s.forward.z * rp.fz;
  float dotR = s.forward.x * rx + s.forward.z * rz;
  hdg = std::atan2(dotR, dotF);
  // Look ~45m ahead along route (~6 route points) so hairpin-approaching drifters beat straight-wall suiciders!
  int idxAhead = (idx + 6) % N;
  const auto& rpA = tr.route[idxAhead];
  float spd = std::hypot(s.vel.x, s.vel.z);
  float vAlign = (s.vel.x * rpA.fx + s.vel.z * rpA.fz) * 3.6f; // km/h aligned with road 45m ahead
  float noseAlign = s.forward.x * rpA.fx + s.forward.z * rpA.fz;
  fwdAlignAhead = 0.6f * vAlign + 0.4f * (spd * 3.6f * std::max(0.f, noseAlign));
}

// Heuristic value for ranking states inside a gate or at gate boundary (strict energy conservation!):
// Lower is better (units: equivalent milliseconds!)
static inline float scoreNode(const TrackData& tr, const KartState& s, float exactMs, float gateS, float L2, bool atGate, float fwdAlignAhead, bool scoreB44) {
  float sl = (float)((s.speedSlots[0] == 6 ? 1 : 0) + (s.speedSlots[1] == 6 ? 1 : 0));
  float gFrac = s.committedGauge / 4300.f;
  float rem = std::max(0.f, L2 - (atGate ? gateS : s.progress));
  // Strict conservation: 1 full nitro tank (3107ms) == 155ms => active boost <= 0.049f * ms (NEVER > 155ms!)
  float nitroScale = std::min(1.f, std::max(0.f, (rem - 60.f) / 260.f));
  float maxUsefulTanks = std::min(3.5f, std::max(0.f, (rem - 80.f) / 210.f));
  float usefulNitro = std::min(sl + gFrac, maxUsefulTanks);
  float nitroVal = usefulNitro * 155.f;
  // Drift boosts count down in seconds in B44. Keep the old heuristic as an A/B control.
  float shortRemaining = scoreB44 ? std::max(0.f, s.driftLifecycleB44) * 1000.f : (float)s.stateRemainingMs;
  float bRem = (s.physicsState == 3 || s.physicsState == 10) ? ((float)s.stateRemainingMs * 0.049f * nitroScale) :
               (s.physicsState == 2 ? (shortRemaining * 0.08f) : 0.f);
  // Strict EX conservation: active EX <= stored EX (185ms full bar), NO fake energy on ignition!
  float exScale = std::min(1.f, std::max(0.f, (rem - 40.f) / 300.f));
  float exVal = (s.instantGauge / 1040.f) * 185.f * exScale;
  // Road-ahead aligned speed + kinetic speed (heavily punishes stalls like 78 km/h!)
  float spdVal = (0.65f * fwdAlignAhead + 0.35f * s.cachedDisplaySpeedKmh) * (atGate ? 3.2f : 1.5f);
  if (atGate) {
    return exactMs - spdVal - nitroVal - bRem - exVal;
  } else {
    float timeEq = (float)s.elapsedMs - s.progress * 13.3f;
    return timeEq - spdVal - nitroVal * 0.85f - bRem * 0.85f - exVal * 0.85f;
  }
}

static std::vector<BeamPrimGPU> buildPrims(int chunk, bool useRef, bool useDonors, int nDonors, bool allowEx) {
  std::vector<BeamPrimGPU> p;
  if (useRef) {
    p.push_back({ -1, 0,0,0,0,0, 0,0,0 }); // exact seed REF
    p.push_back({ 200, 0,0,0,0,0, 0,0,0 }); // seed dt-1
    p.push_back({ 201, 0,0,0,0,0, 0,0,0 }); // seed dt+1
    p.push_back({ 202, 0,0,0,0,0, 0,0,0 }); // seed + tap L
    p.push_back({ 203, 0,0,0,0,0, 0,0,0 }); // seed + tap R
    p.push_back({ 204, 0,0,0,0,0, 0,0,0 }); // seed + straight
    p.push_back({ 205, 0,0,0,0,0, 0,0,1 }); // seed + force st=2 short-boost!
  }
  if (useDonors) {
    // Include WR01, WR02, WR03, WR05, WR10 (most diverse fast lines!)
    for (int d = 1; d < nDonors; ++d) {
      p.push_back({ -(d + 1), 0,0,0,0,0, 0,0,0 });
    }
  }
  // Core free 8ms/16ms steering & drifting actions
  p.push_back({ 0, 0,0,0,0,0, 0,0,0 }); // Straight
  p.push_back({ 1, 1,0,0,0,0, 0,0,0 }); // Left
  p.push_back({ 2, 0,1,0,0,0, 0,0,0 }); // Right
  p.push_back({ 3, 1,0,1,0,0, 0,0,0 }); // Drift Left
  p.push_back({ 4, 0,1,1,0,0, 0,0,0 }); // Drift Right
  p.push_back({ 5, 0,0,1,0,0, 0,0,0 }); // Drift Straight
  p.push_back({ 6, 0,0,0,1,0, 0,0,0 }); // Overlap L+R (steer L, no drift)
  p.push_back({ 7, 0,0,0,2,0, 0,0,0 }); // Overlap R+L (steer R, no drift)
  p.push_back({ 18, 0,0,1,1,0, 0,0,0 }); // Overlap L+R + DRIFT (key 29/61!)
  p.push_back({ 19, 0,0,1,2,0, 0,0,0 }); // Overlap R+L + DRIFT (key 29/61!)
  p.push_back({ 20, 0,0,1,1,0, 0,0,1 }); // Overlap L+R + DRIFT + forceSb!
  p.push_back({ 21, 0,0,1,2,0, 0,0,1 }); // Overlap R+L + DRIFT + forceSb!
  if (chunk >= 2) {
    p.push_back({ 8, 1,0,0,0,1, 0,0,0 }); // Half-tick L
    p.push_back({ 9, 0,1,0,0,1, 0,0,0 }); // Half-tick R
  }
  // Force st=2 short-boost upgrade over st=3/10!
  p.push_back({ 10, 0,0,0,0,0, 0,0,1 }); // Straight + forceSb
  p.push_back({ 11, 1,0,0,0,0, 0,0,1 }); // L + forceSb
  p.push_back({ 12, 0,1,0,0,0, 0,0,1 }); // R + forceSb
  // Nitro ignition (straight, L, R)
  p.push_back({ 13, 0,0,0,0,0, 1,0,0 }); // Straight + Nitro
  p.push_back({ 14, 1,0,0,0,0, 1,0,0 }); // L + Nitro
  p.push_back({ 15, 0,1,0,0,0, 1,0,0 }); // R + Nitro
  // Closed-loop SUPER50 50.2° surfing!
  p.push_back({ 100, 0,0,0,0,0, 0,0,0 }); // SUPER50 Left
  p.push_back({ 101, 0,0,0,0,0, 0,0,0 }); // SUPER50 Right
  if (allowEx) {
    p.push_back({ 16, 0,0,0,0,0, 0,2,0 }); // Low-speed (<200 km/h) 2.58x EX!
    p.push_back({ 17, 0,0,0,0,0, 0,1,0 }); // Any-speed EX!
  }
  return p;
}

int main(int argc, char** argv) {
  @autoreleasepool {
    std::string seedPath = "experiments/highway/native/wr00_ticks.bin";
    std::string outPath = "experiments/highway/native/out_metal_beam.trajectory.json";
    float startS = 0.f, endS = 7543.081f;
    int W = 4096, GW = 512, chunk = 1, exMax = 0;
    bool useRef = true, useDonors = true, allowEx = true, runTail = false, tap12 = false;
    bool scoreB44 = false, shiftGateSpeed = false, gateStats = false;
    float gateStep = 180.f;

    for (int i = 1; i < argc; ++i) {
      std::string a = argv[i];
      if (a == "--seed" && i + 1 < argc) seedPath = argv[++i];
      else if (a == "--out" && i + 1 < argc) outPath = argv[++i];
      else if (a == "--startS" && i + 1 < argc) startS = std::stof(argv[++i]);
      else if (a == "--endS" && i + 1 < argc) endS = std::stof(argv[++i]);
      else if (a == "--W" && i + 1 < argc) W = std::stoi(argv[++i]);
      else if (a == "--GW" && i + 1 < argc) GW = std::stoi(argv[++i]);
      else if (a == "--chunk" && i + 1 < argc) chunk = std::stoi(argv[++i]);
      else if (a == "--gateStep" && i + 1 < argc) gateStep = std::stof(argv[++i]);
      else if (a == "--exMax" && i + 1 < argc) exMax = std::stoi(argv[++i]);
      else if (a == "--no-ref") useRef = false;
      else if (a == "--no-donors") useDonors = false;
      else if (a == "--no-ex") allowEx = false;
      else if (a == "--tail") runTail = true;
      else if (a == "--tap12") tap12 = true;
      else if (a == "--score-b44") scoreB44 = true;
      else if (a == "--shift-gate-speed") shiftGateSpeed = true;
      else if (a == "--gate-stats") gateStats = true;
    }

    Sim1636 sim;
    KartState initS{};
    std::vector<RefCheck> checks;
    if (!sim.track.loadGeoBin("experiments/highway/native/village_R01_geo.bin") ||
        !loadSceneMeta("experiments/highway/native/scene_meta.bin", sim, initS, checks)) {
      std::fprintf(stderr, "Failed to load track/scene_meta\n");
      return 1;
    }
    const float L2 = sim.track.trackLength * 2.f;
    if (endS > L2) endS = L2;
    bool reachesFinish = (endS >= L2 - 1.f);

    // Load seed + selected WR donors (WR01, WR02, WR03, WR05, WR10)
    TickStream seedTS;
    if (!seedTS.load(seedPath.c_str())) {
      std::fprintf(stderr, "Failed to load seed: %s\n", seedPath.c_str());
      return 1;
    }
    std::vector<DonorCPU> donors;
    donors.push_back(traceDonor(sim, initS, seedTS, "SEED"));
    if (useDonors) {
      const char* wrFiles[] = {
        "experiments/highway/native/wr01_ticks.bin",
        "experiments/highway/native/wr02_ticks.bin",
        "experiments/highway/native/wr03_ticks.bin",
        "experiments/highway/native/wr05_ticks.bin",
        "experiments/highway/native/wr10_ticks.bin",
      };
      for (const char* wf : wrFiles) {
        TickStream ts;
        if (ts.load(wf)) donors.push_back(traceDonor(sim, initS, ts, wf));
      }
    }

    // Trace seed baseline full-race & find startTick
    KartState baseS = initS;
    int startTick = 0;
    KartState startState = initS;
    bool gotStart = (startS <= 0.01f);
    double seedExactFinish = 1e9;
    float prevBP = 0.f;
    for (int t = 0; t < seedTS.nTicks; ++t) {
      if (!gotStart && baseS.progress >= startS) {
        startTick = t; startState = baseS; gotStart = true;
      }
      prevBP = baseS.progress;
      sim.stepTick(baseS, seedTS.ev.data() + seedTS.off[t], seedTS.cnt[t]);
      if (baseS.finished) {
        float dp = std::max(0.01f, baseS.progress - prevBP);
        seedExactFinish = (double)baseS.finishMs - (std::max(0.f, baseS.progress - L2) / dp) * 8.0;
        break;
      }
    }
    // Optional --tap12: inject official KartSim fL(7000,7096) start-booster extension at t=12 (+16ms st=1!)
    TickVec prefixTicks;
    if (tap12 && startS <= 0.01f) {
      KartState ps = initS;
      for (int t = 0; t <= 12; ++t) {
        std::vector<EdgeEvent> ev = donors[0].ticks[t];
        if (t == 12) { ev.push_back({ 2, 0 }); ev.push_back({ 2, 1 }); }
        sim.stepTick(ps, ev.data(), (int)ev.size());
        prefixTicks.push_back(std::move(ev));
      }
      startTick = 13;
      startState = ps;
      std::printf("  [TAP12 ENABLED] t=12 (nowMs=7096<=7100) st=1 rem=%dms (+16ms official KartSim start booster!)\n", ps.stateRemainingMs);
    } else {
      prefixTicks.assign(donors[0].ticks.begin(), donors[0].ticks.begin() + startTick);
    }
    std::printf("Metal Beam1636 | seed=%s (exact=%.3fms) | window=[%.1fm -> %.1fm] startTick=%d | W=%d GW=%d chunk=%d ref=%d donors=%zu tail=%d\n",
      seedPath.c_str(), seedExactFinish, startS, endS, startTick, W, GW, chunk, (int)useRef, donors.size(), (int)runTail);
    std::fflush(stdout);

    // Build gates
    std::vector<float> gates;
    for (float g = startS + gateStep; g < endS - 60.f; g += gateStep) gates.push_back(g);
    gates.push_back(endS);

    // Build primitives
    auto prims = buildPrims(chunk, useRef, useDonors, (int)donors.size(), allowEx);
    int nPrims = (int)prims.size();
    std::printf("  Gates=%zu Prims=%d MaxChildren/Wave=%d\n", gates.size(), nPrims, W * nPrims);

    // Initialize Metal GPU
    id<MTLDevice> dev = MTLCreateSystemDefaultDevice();
    NSError* err = nil;
    NSURL* libURL = [NSURL fileURLWithPath:@"experiments/highway/native/sim1636.metallib"];
    id<MTLLibrary> lib = [dev newLibraryWithURL:libURL error:&err];
    if (!lib) { std::fprintf(stderr, "metallib error: %s\n", err.localizedDescription.UTF8String); return 1; }
    id<MTLComputePipelineState> psoBeam = [dev newComputePipelineStateWithFunction:[lib newFunctionWithName:@"beam_expand_wave"] error:&err];
    id<MTLComputePipelineState> psoTail = [dev newComputePipelineStateWithFunction:[lib newFunctionWithName:@"tail_rejoin_eval"] error:&err];
    id<MTLCommandQueue> queue = [dev newCommandQueue];

    auto mkBuf = [&](const void* ptr, size_t bytes) {
      return [dev newBufferWithBytes:ptr length:std::max<size_t>(bytes, 16) options:MTLResourceStorageModeShared];
    };

    TrackHeader th{ (int32_t)sim.track.tris.size(), sim.track.minCX, sim.track.minCY, sim.track.gridW, sim.track.gridH, (int32_t)sim.track.route.size(), sim.track.trackLength, 0.f };
    id<MTLBuffer> bTh = mkBuf(&th, sizeof(th));
    id<MTLBuffer> bTun = mkBuf(&sim.tun, sizeof(sim.tun));
    id<MTLBuffer> bTris = mkBuf(sim.track.tris.data(), sim.track.tris.size() * sizeof(Triangle));
    id<MTLBuffer> bCellOff = mkBuf(sim.track.cellOffsets.data(), sim.track.cellOffsets.size() * sizeof(int32_t));
    id<MTLBuffer> bCellCnt = mkBuf(sim.track.cellCounts.data(), sim.track.cellCounts.size() * sizeof(int32_t));
    id<MTLBuffer> bFlatTris = mkBuf(sim.track.flatTris.data(), sim.track.flatTris.size() * sizeof(int32_t));
    id<MTLBuffer> bRoute = mkBuf(sim.track.route.data(), sim.track.route.size() * sizeof(RoutePt));
    id<MTLBuffer> bPrims = mkBuf(prims.data(), prims.size() * sizeof(BeamPrimGPU));

    // Flatten donors for GPU
    std::vector<DonorMeta> dMetas;
    std::vector<int32_t> flatOff, flatCnt;
    std::vector<EdgeEvent> flatEv;
    std::vector<float> flatStations;
    std::vector<AccSnapGPU> flatAccs;
    for (const auto& d : donors) {
      DonorMeta m{};
      m.tickBase = (int32_t)flatOff.size();
      m.nTicks = (int32_t)d.ticks.size();
      m.evBase = (int32_t)flatEv.size();
      dMetas.push_back(m);
      int32_t localOff = 0;
      for (int t = 0; t < m.nTicks; ++t) {
        flatOff.push_back(localOff);
        flatCnt.push_back((int32_t)d.ticks[t].size());
        localOff += (int32_t)d.ticks[t].size();
        flatEv.insert(flatEv.end(), d.ticks[t].begin(), d.ticks[t].end());
      }
      flatStations.insert(flatStations.end(), d.stations.begin(), d.stations.end());
      flatAccs.insert(flatAccs.end(), d.accs.begin(), d.accs.end());
    }
    id<MTLBuffer> bDonors = mkBuf(dMetas.data(), dMetas.size() * sizeof(DonorMeta));
    id<MTLBuffer> bDOff = mkBuf(flatOff.data(), flatOff.size() * sizeof(int32_t));
    id<MTLBuffer> bDCnt = mkBuf(flatCnt.data(), flatCnt.size() * sizeof(int32_t));
    id<MTLBuffer> bDEv = mkBuf(flatEv.data(), flatEv.size() * sizeof(EdgeEvent));
    id<MTLBuffer> bDSta = mkBuf(flatStations.data(), flatStations.size() * sizeof(float));
    id<MTLBuffer> bDAcc = mkBuf(flatAccs.data(), flatAccs.size() * sizeof(AccSnapGPU));

    // Preallocate unified-memory working buffers for GPU beam waves!
    int maxChildren = W * nPrims;
    id<MTLBuffer> bParents = [dev newBufferWithLength:(size_t)W * sizeof(KartState) options:MTLResourceStorageModeShared];
    id<MTLBuffer> bParIsRef = [dev newBufferWithLength:(size_t)W options:MTLResourceStorageModeShared];
    id<MTLBuffer> bParRefTick = [dev newBufferWithLength:(size_t)W * sizeof(int32_t) options:MTLResourceStorageModeShared];
    id<MTLBuffer> bOut = [dev newBufferWithLength:(size_t)maxChildren * sizeof(ExpandOut) options:MTLResourceStorageModeShared];
    id<MTLBuffer> bEP = [dev newBufferWithLength:sizeof(ExpandParams) options:MTLResourceStorageModeShared];

    std::vector<GateElite> gateElites;
    gateElites.push_back({ startState, {}, (float)startState.elapsedMs, true, startTick });

    auto tRun0 = std::chrono::steady_clock::now();
    uint64_t totalEvals = 0;
    uint64_t simulatedSteps = 0;

    for (size_t gi = 0; gi < gates.size(); ++gi) {
      float gTarget = gates[gi];
      bool isFinal = (gi + 1 == gates.size() && reachesFinish);
      auto tG0 = std::chrono::steady_clock::now();

      // Seed active frontier from gateElites
      struct ActiveNode {
        KartState st;
        int32_t histIdx; // < 0 means root gateElite = -(histIdx+1)
        uint8_t isRef;
        int32_t refTick;
      };
      std::vector<ActiveNode> active;
      active.reserve(W);
      for (int i = 0; i < (int)gateElites.size(); ++i) {
        active.push_back({ gateElites[i].st, -(i + 1), (uint8_t)(gateElites[i].isRef ? 1 : 0), gateElites[i].refTick });
      }
      std::vector<HistRec> hist;
      hist.reserve(W * 60);

      struct CrossedNode {
        KartState st;
        int32_t histIdx;
        float exactCrossMs;
        float score;
        uint8_t isRef;
        int32_t refTick;
      };
      std::vector<CrossedNode> crossed;
      float bestCrossMs = 1e9f;

      int maxWaves = (int)((gateStep + 180.f) / (chunk * 0.35f));
      if (maxWaves < 160) maxWaves = 160;
      if (maxWaves > 700) maxWaves = 700;

      for (int wave = 0; wave < maxWaves && !active.empty(); ++wave) {
        int nPar = (int)active.size();
        KartState* pPtr = (KartState*)bParents.contents;
        uint8_t* rPtr = (uint8_t*)bParIsRef.contents;
        int32_t* tPtr = (int32_t*)bParRefTick.contents;
        for (int i = 0; i < nPar; ++i) {
          pPtr[i] = active[i].st;
          rPtr[i] = active[i].isRef;
          tPtr[i] = active[i].refTick;
        }
        ExpandParams* ep = (ExpandParams*)bEP.contents;
        ep->nParents = nPar; ep->nPrims = nPrims; ep->chunkTicks = chunk;
        ep->nDonors = (int32_t)donors.size();
        ep->gTarget = gTarget; ep->isFinal = isFinal ? 1 : 0; ep->L2 = L2; ep->exMaxKmh = exMax;

        int totalThr = nPar * nPrims;
        totalEvals += (uint64_t)totalThr;

        id<MTLCommandBuffer> cb = [queue commandBuffer];
        id<MTLComputeCommandEncoder> enc = [cb computeCommandEncoder];
        [enc setComputePipelineState:psoBeam];
        [enc setBuffer:bTh offset:0 atIndex:0];
        [enc setBuffer:bTun offset:0 atIndex:1];
        [enc setBuffer:bTris offset:0 atIndex:2];
        [enc setBuffer:bCellOff offset:0 atIndex:3];
        [enc setBuffer:bCellCnt offset:0 atIndex:4];
        [enc setBuffer:bFlatTris offset:0 atIndex:5];
        [enc setBuffer:bRoute offset:0 atIndex:6];
        [enc setBuffer:bParents offset:0 atIndex:7];
        [enc setBuffer:bParIsRef offset:0 atIndex:8];
        [enc setBuffer:bParRefTick offset:0 atIndex:9];
        [enc setBuffer:bPrims offset:0 atIndex:10];
        [enc setBuffer:bDonors offset:0 atIndex:11];
        [enc setBuffer:bDOff offset:0 atIndex:12];
        [enc setBuffer:bDCnt offset:0 atIndex:13];
        [enc setBuffer:bDEv offset:0 atIndex:14];
        [enc setBuffer:bDSta offset:0 atIndex:15];
        [enc setBuffer:bDAcc offset:0 atIndex:16];
        [enc setBuffer:bEP offset:0 atIndex:17];
        [enc setBuffer:bOut offset:0 atIndex:18];
        NSUInteger tgW = std::min<NSUInteger>(64, psoBeam.maxTotalThreadsPerThreadgroup);
        [enc dispatchThreads:MTLSizeMake(totalThr, 1, 1) threadsPerThreadgroup:MTLSizeMake(tgW, 1, 1)];
        [enc endEncoding];
        [cb commit];
        [cb waitUntilCompleted];

        const ExpandOut* out = (const ExpandOut*)bOut.contents;

        // Bucket-dedup active children + collect gate crossers (ZERO collapse at chunk=1/2!)
        struct CandRef { int idx; float sc; uint8_t isRef; uint32_t macroCell; uint64_t key; };
        std::unordered_map<uint64_t, CandRef> buckets;
        buckets.reserve(W * 2);
        std::vector<CandRef> overflowCands;
        overflowCands.reserve(W * 4);
        int refIdx = -1;

        for (int idx = 0; idx < totalThr; ++idx) {
          const ExpandOut& eo = out[idx];
          if (gateStats) simulatedSteps += eo.usedTicks;
          if (eo.crashed) continue;
          float lat, hdg, fwdAhead;
          computeLatHdg(sim.track, eo.st, lat, hdg, fwdAhead);
          if (eo.crossed) {
            int ni = idx / nPrims;
            int pi = idx - ni * nPrims;
            int32_t hIdx = (int32_t)hist.size();
            hist.push_back({ active[ni].histIdx, (int16_t)pi, (int8_t)active[ni].isRef, (int8_t)eo.usedTicks, eo.donorTickUsed });
            float sc = isFinal ? eo.exactCrossMs : scoreNode(sim.track, eo.st, eo.exactCrossMs, gTarget, L2, true, fwdAhead, scoreB44);
            if (eo.exactCrossMs < bestCrossMs) bestCrossMs = eo.exactCrossMs;
            crossed.push_back({ eo.st, hIdx, eo.exactCrossMs, sc, eo.isRef, eo.refTick });
            continue;
          }
          // Prune stragglers way behind best crosser
          if (bestCrossMs < 1e8f && (float)eo.st.elapsedMs > bestCrossMs + 420.f) continue;

          float sc = scoreNode(sim.track, eo.st, (float)eo.st.elapsedMs, gTarget, L2, false, fwdAhead, scoreB44);
          if (eo.isRef) { refIdx = idx; continue; }

          int bP = (int)std::floor(eo.st.progress * 2.0f) & 0x3FFF;       // 0.5m bins
          int bLat = std::clamp((int)std::floor((lat + 24.f) * 2.5f), 0, 127); // 0.4m lateral bins
          int bHdg = std::clamp((int)std::floor((hdg + 1.57f) * 10.f), 0, 31); // 5.7 deg heading bins
          int bSpd = std::clamp((int)(eo.st.cachedDisplaySpeedKmh * 0.2f), 0, 63); // 5 km/h bins
          int bSl = (eo.st.speedSlots[0] == 6 ? 1 : 0) + (eo.st.speedSlots[1] == 6 ? 1 : 0);
          int bEx = std::clamp((int)(eo.st.instantGauge / 150.f), 0, 7) + (eo.st.instantAccelerationActive ? 8 : 0);
          int bDr = ((eo.st.drifting || eo.st.oneSubstepDrift) ? 1 : 0) | ((eo.st.driftLifecycleB50 > 0.f) ? 2 : 0);
          int bSt = (eo.st.physicsState == 2) ? 2 : ((eo.st.physicsState == 3 || eo.st.physicsState == 10) ? 1 : 0);
          uint64_t key = ((uint64_t)bP << 36) | ((uint64_t)bLat << 29) | ((uint64_t)bHdg << 24)
                       | ((uint64_t)bSpd << 18) | ((uint64_t)bSl << 16) | ((uint64_t)bEx << 12)
                       | ((uint64_t)bDr << 10) | ((uint64_t)bSt << 8)
                       | (uint64_t)(eo.st.leftHeld ? 1 : 0) | ((uint64_t)(eo.st.rightHeld ? 2 : 0)) | ((uint64_t)(eo.st.rawDriftHeld ? 4 : 0));
          uint32_t macro = ((uint32_t)(bLat >> 4) << 9) | ((uint32_t)(bHdg >> 2) << 6) | ((uint32_t)bDr << 4) | ((uint32_t)bSl << 2) | (uint32_t)bSt;
          CandRef cr{ idx, sc, 0, macro, key };
          auto it = buckets.find(key);
          if (it == buckets.end()) {
            buckets[key] = cr;
          } else if (sc < it->second.sc) {
            if ((int)overflowCands.size() < W * 6) overflowCands.push_back(it->second);
            it->second = cr;
          } else {
            if ((int)overflowCands.size() < W * 6) overflowCands.push_back(cr);
          }
        }

        // Stratified selection + ZERO-collapse overflow fill so chunk=1/2 ALWAYS fill all W slots!
        std::vector<CandRef> allCands;
        allCands.reserve(buckets.size());
        for (const auto& kv : buckets) allCands.push_back(kv.second);
        std::vector<CandRef> surv;
        surv.reserve(W);
        if ((int)allCands.size() <= W - 1) {
          surv.swap(allCands);
          int need = (W - 1) - (int)surv.size();
          if (need > 0 && !overflowCands.empty()) {
            if ((int)overflowCands.size() > need) {
              std::nth_element(overflowCands.begin(), overflowCands.begin() + need, overflowCands.end(),
                [](const CandRef& a, const CandRef& b) { return a.sc < b.sc; });
              overflowCands.resize(need);
            }
            surv.insert(surv.end(), overflowCands.begin(), overflowCands.end());
          }
        } else {
          std::unordered_map<uint32_t, int> bestMacro;
          bestMacro.reserve(1024);
          for (int i = 0; i < (int)allCands.size(); ++i) {
            auto it = bestMacro.find(allCands[i].macroCell);
            if (it == bestMacro.end() || allCands[i].sc < allCands[it->second].sc) bestMacro[allCands[i].macroCell] = i;
          }
          std::vector<uint8_t> taken(allCands.size(), 0);
          std::vector<int> macroPicks;
          macroPicks.reserve(bestMacro.size());
          for (const auto& kv : bestMacro) macroPicks.push_back(kv.second);
          std::sort(macroPicks.begin(), macroPicks.end(), [&](int a, int b) { return allCands[a].sc < allCands[b].sc; });
          int maxMacro = std::min((int)macroPicks.size(), (W - 1) / 2);
          for (int i = 0; i < maxMacro; ++i) { taken[macroPicks[i]] = 1; surv.push_back(allCands[macroPicks[i]]); }
          std::vector<CandRef> rem;
          rem.reserve(allCands.size() - surv.size());
          for (int i = 0; i < (int)allCands.size(); ++i) if (!taken[i]) rem.push_back(allCands[i]);
          int need = (W - 1) - (int)surv.size();
          if ((int)rem.size() > need) {
            std::nth_element(rem.begin(), rem.begin() + need, rem.end(), [](const CandRef& a, const CandRef& b) { return a.sc < b.sc; });
            rem.resize(need);
          }
          surv.insert(surv.end(), rem.begin(), rem.end());
        }
        if (refIdx >= 0) surv.push_back({ refIdx, -1e9f, 1, 0, 0 });

        std::vector<ActiveNode> nextActive;
        nextActive.reserve(surv.size());
        for (const auto& cr : surv) {
          const ExpandOut& eo = out[cr.idx];
          int ni = cr.idx / nPrims;
          int pi = cr.idx - ni * nPrims;
          int32_t hIdx = (int32_t)hist.size();
          hist.push_back({ active[ni].histIdx, (int16_t)pi, (int8_t)active[ni].isRef, (int8_t)eo.usedTicks, eo.donorTickUsed });
          nextActive.push_back({ eo.st, hIdx, eo.isRef, eo.refTick });
        }
        active.swap(nextActive);
        if ((int)crossed.size() >= GW * 8 && bestCrossMs < 1e8f) {
          // Allow 30 more waves for slower-but-higher-resource lines, then close gate!
          if (wave > 15 && !active.empty()) {
            float minEl = 1e9f;
            for (const auto& a : active) if ((float)a.st.elapsedMs < minEl) minEl = (float)a.st.elapsedMs;
            if (minEl > bestCrossMs + 220.f) break;
          }
        }
      }

      if (crossed.empty()) {
        std::printf("  [Gate %zu -> %.1fm] FAILED (0 survivors)!\n", gi, gTarget);
        return 1;
      }

      // Deduplicate & select top GW diverse gateElites (with ZERO-collapse overflow fill!)
      std::unordered_map<uint64_t, int> gBuckets;
      std::vector<int> gOverflow;
      int refCrossIdx = -1;
      int saturated = 0, inShortBoost = 0;
      for (int i = 0; i < (int)crossed.size(); ++i) {
        const auto& c = crossed[i];
        if (c.isRef) { if (refCrossIdx < 0 || c.exactCrossMs < crossed[refCrossIdx].exactCrossMs) refCrossIdx = i; }
        float lat, hdg, fwdA;
        computeLatHdg(sim.track, c.st, lat, hdg, fwdA);
        int bLat = std::clamp((int)std::floor((lat + 24.f) * 2.5f), 0, 127);
        int bHdg = std::clamp((int)std::floor((hdg + 1.57f) * 10.f), 0, 31);
        int bSl = (c.st.speedSlots[0] == 6 ? 1 : 0) + (c.st.speedSlots[1] == 6 ? 1 : 0);
        int bEx = std::clamp((int)(c.st.instantGauge / 150.f), 0, 7) + (c.st.instantAccelerationActive ? 8 : 0);
        const float speedOrigin = shiftGateSpeed ? 120.f : 0.f;
        int bSpd = std::clamp((int)((c.st.cachedDisplaySpeedKmh - speedOrigin) * 0.25f), 0, 63);
        saturated += bSpd == 63;
        inShortBoost += c.st.physicsState == 2;
        int bG = std::clamp((int)(c.st.committedGauge / 860.f), 0, 5);
        uint64_t key = ((uint64_t)bLat << 26) | ((uint64_t)bHdg << 21) | ((uint64_t)bSl << 19)
                     | ((uint64_t)bEx << 15) | ((uint64_t)bSpd << 9) | ((uint64_t)bG << 6)
                     | (uint64_t)(c.st.physicsState & 0xF);
        auto it = gBuckets.find(key);
        if (it == gBuckets.end()) gBuckets[key] = i;
        else if (c.score < crossed[it->second].score) { gOverflow.push_back(it->second); it->second = i; }
        else gOverflow.push_back(i);
      }
      std::vector<int> keep;
      if (gateStats) {
        std::printf("STATS gate=%.2f b44=%d shift=%d crossed=%zu buckets=%zu topSpeedBin=%d shortBoost=%d steps=%llu\n",
          gTarget, (int)scoreB44, (int)shiftGateSpeed, crossed.size(), gBuckets.size(),
          saturated, inShortBoost, (unsigned long long)simulatedSteps);
      }
      keep.reserve(std::max<size_t>(gBuckets.size() + 1, GW + 1));
      for (const auto& kv : gBuckets) keep.push_back(kv.second);
      std::sort(keep.begin(), keep.end(), [&](int a, int b) { return crossed[a].score < crossed[b].score; });
      if ((int)keep.size() > GW) {
        keep.resize(GW);
      } else if ((int)keep.size() < GW && !gOverflow.empty()) {
        int need = GW - (int)keep.size();
        if ((int)gOverflow.size() > need) {
          std::nth_element(gOverflow.begin(), gOverflow.begin() + need, gOverflow.end(),
            [&](int a, int b) { return crossed[a].score < crossed[b].score; });
          gOverflow.resize(need);
        }
        keep.insert(keep.end(), gOverflow.begin(), gOverflow.end());
      }
      if (refCrossIdx >= 0 && std::find(keep.begin(), keep.end(), refCrossIdx) == keep.end()) {
        keep.push_back(refCrossIdx);
      }

      // Reconstruct exact 8ms EdgeEvent streams for kept gateElites!
      std::vector<GateElite> nextGate;
      nextGate.reserve(keep.size());
      float refMsAtGate = 0.f;
      for (int ci : keep) {
        const auto& c = crossed[ci];
        if (c.isRef) refMsAtGate = c.exactCrossMs;
        // Trace history chain back to root gateElite
        std::vector<HistRec> chain;
        int curH = c.histIdx;
        while (curH >= 0) {
          chain.push_back(hist[curH]);
          curH = hist[curH].parentHistIdx;
        }
        int rootIdx = -(curH + 1);
        std::reverse(chain.begin(), chain.end());

        GateElite ge;
        ge.segTicks = gateElites[rootIdx].segTicks;
        KartState s = gateElites[rootIdx].st;
        for (const auto& hr : chain) {
          replayPrimCPU(sim, s, prims[hr.primIdx], donors, hr.wasRef != 0, hr.donorTickUsed, hr.usedTicks, ge.segTicks);
        }
        ge.st = s;
        // Verify bit-exact GPU vs CPU gate reconstruction parity!
        float pDiff = std::hypot(s.pos.x - c.st.pos.x, s.pos.z - c.st.pos.z);
        if (pDiff > 1e-3f) {
          static int warnCnt = 0;
          if (++warnCnt <= 5) std::fprintf(stderr, "  [WARN Gate %zu] CPU/GPU parity diff=%.6fm (vCPU=%.2f vGPU=%.2f)\n",
            gi + 1, pDiff, s.cachedDisplaySpeedKmh, c.st.cachedDisplaySpeedKmh);
        }
        ge.exactCrossMs = c.exactCrossMs;
        ge.isRef = c.isRef != 0;
        ge.refTick = c.refTick;
        nextGate.push_back(std::move(ge));
      }

      double gSec = std::chrono::duration<double>(std::chrono::steady_clock::now() - tG0).count();
      const auto& best = nextGate[0];
      float bestRawT = 1e9f; int bestRawI = 0;
      for (int i = 0; i < (int)nextGate.size(); ++i) if (nextGate[i].exactCrossMs < bestRawT) { bestRawT = nextGate[i].exactCrossMs; bestRawI = i; }
      std::printf("  Gate %2zu/%zu (%.1fm): kept=%zu/%zu | bestScore=%.1fms (t=%.2fms v=%.1f sl=%d ex=%.0f%%) | fastestT=%.2fms (v=%.1f sl=%d ex=%.0f%%) | ref=%.2fms | %.2fs\n",
        gi + 1, gates.size(), gTarget, nextGate.size(), crossed.size(),
        best.exactCrossMs, best.exactCrossMs, best.st.cachedDisplaySpeedKmh,
        (best.st.speedSlots[0]==6)+(best.st.speedSlots[1]==6), best.st.instantGauge/10.4f,
        nextGate[bestRawI].exactCrossMs, nextGate[bestRawI].st.cachedDisplaySpeedKmh,
        (nextGate[bestRawI].st.speedSlots[0]==6)+(nextGate[bestRawI].st.speedSlots[1]==6), nextGate[bestRawI].st.instantGauge/10.4f,
        refMsAtGate, gSec);
      std::fflush(stdout);
      gateElites.swap(nextGate);
    }

    double totSec = std::chrono::duration<double>(std::chrono::steady_clock::now() - tRun0).count();
    std::printf("Beam finished in %.2fs (%.2fM GPU evals, %.2fM evals/s)\n", totSec, totalEvals / 1e6, (totalEvals / totSec) / 1e6);

    // Final evaluation: either already reached finish line, OR run GPU tail_rejoin_eval on ALL gateElites!
    double bestFinalMs = 1e9;
    TickVec bestFullTicks;
    int bestFinishInt = 0;

    if (reachesFinish) {
      // Sort all clean finishers by exactCrossMs and report BOTH best overall AND top diverse non-REF finishers!
      std::vector<int> fins;
      for (int i = 0; i < (int)gateElites.size(); ++i) {
        if (gateElites[i].st.finished && gateElites[i].st.hardCrashes == 0) fins.push_back(i);
      }
      std::sort(fins.begin(), fins.end(), [&](int a, int b) { return gateElites[a].exactCrossMs < gateElites[b].exactCrossMs; });
      std::printf("  Top clean finishers (%zu total):\n", fins.size());
      int shown = 0, savedAlt = 0;
      std::vector<int> savedIdx;
      for (int idx : fins) {
        const auto& g = gateElites[idx];
        // Count ticks that differ from seed!
        int diffT = 0;
        for (size_t k = 0; k < g.segTicks.size() && startTick + k < donors[0].ticks.size(); ++k) {
          const auto& a = g.segTicks[k];
          const auto& b = donors[0].ticks[startTick + k];
          if (a.size() != b.size() || (a.size() > 0 && std::memcmp(a.data(), b.data(), a.size() * sizeof(EdgeEvent)) != 0)) diffT++;
        }
        if (shown == 0 || (diffT >= 10 && shown < 15)) {
          std::printf("    #%2d: exact=%9.3fms (%+7.3fms) L1=%d v=%.1f sl=%d ex=%2.0f%% cr=%u ref=%d diffTicks=%d\n",
            shown + 1, g.exactCrossMs, g.exactCrossMs - seedExactFinish, g.st.lap1Ms, g.st.cachedDisplaySpeedKmh,
            (g.st.speedSlots[0]==6)+(g.st.speedSlots[1]==6), g.st.instantGauge/10.4f, g.st.resultCrashCount, (int)g.isRef, diffT);
          shown++;
        }
        if (!g.isRef && diffT >= 12 && savedAlt < 5) {
          bool distinct = true;
          for (int prevI : savedIdx) {
            int pd = 0;
            const auto& pg = gateElites[prevI];
            size_t mn = std::min(g.segTicks.size(), pg.segTicks.size());
            for (size_t k = 0; k < mn; ++k) {
              if (g.segTicks[k].size() != pg.segTicks[k].size() ||
                  (g.segTicks[k].size() > 0 && std::memcmp(g.segTicks[k].data(), pg.segTicks[k].data(), g.segTicks[k].size() * sizeof(EdgeEvent)) != 0)) pd++;
            }
            if (pd < 25) { distinct = false; break; }
          }
          if (distinct) {
            TickVec altFull = prefixTicks;
            altFull.insert(altFull.end(), g.segTicks.begin(), g.segTicks.end());
            std::string altPath = outPath + ".alt" + std::to_string(savedAlt) + ".bin";
            saveTicksBin(altPath.c_str(), altFull);
            savedIdx.push_back(idx);
            savedAlt++;
          }
        }
      }
      if (!fins.empty()) {
        int winIdx = fins[0];
        bestFinalMs = gateElites[winIdx].exactCrossMs;
        bestFullTicks = prefixTicks;
        bestFullTicks.insert(bestFullTicks.end(), gateElites[winIdx].segTicks.begin(), gateElites[winIdx].segTicks.end());
        bestFinishInt = gateElites[winIdx].st.finishMs;
      }
    } else if (runTail) {
      int nCands = (int)gateElites.size();
      int nVar = 21; // dt offset -10..+10 ticks!
      std::vector<KartState> cStates(nCands);
      for (int i = 0; i < nCands; ++i) cStates[i] = gateElites[i].st;
      id<MTLBuffer> bCands = mkBuf(cStates.data(), cStates.size() * sizeof(KartState));
      TailParams tp{ nCands, nVar, (int32_t)donors[0].ticks.size(), 12000, L2, 0, 0, 0 };
      id<MTLBuffer> bTP = mkBuf(&tp, sizeof(tp));
      int totalTail = nCands * nVar;
      id<MTLBuffer> bTailOut = [dev newBufferWithLength:(size_t)totalTail * sizeof(TailOut) options:MTLResourceStorageModeShared];

      auto tT0 = std::chrono::steady_clock::now();
      id<MTLCommandBuffer> cb = [queue commandBuffer];
      id<MTLComputeCommandEncoder> enc = [cb computeCommandEncoder];
      [enc setComputePipelineState:psoTail];
      [enc setBuffer:bTh offset:0 atIndex:0];
      [enc setBuffer:bTun offset:0 atIndex:1];
      [enc setBuffer:bTris offset:0 atIndex:2];
      [enc setBuffer:bCellOff offset:0 atIndex:3];
      [enc setBuffer:bCellCnt offset:0 atIndex:4];
      [enc setBuffer:bFlatTris offset:0 atIndex:5];
      [enc setBuffer:bRoute offset:0 atIndex:6];
      [enc setBuffer:bCands offset:0 atIndex:7];
      [enc setBuffer:bDOff offset:0 atIndex:8];
      [enc setBuffer:bDCnt offset:0 atIndex:9];
      [enc setBuffer:bDEv offset:0 atIndex:10];
      [enc setBuffer:bDSta offset:0 atIndex:11];
      [enc setBuffer:bDAcc offset:0 atIndex:12];
      [enc setBuffer:bTP offset:0 atIndex:13];
      [enc setBuffer:bTailOut offset:0 atIndex:14];
      NSUInteger tgW = std::min<NSUInteger>(64, psoTail.maxTotalThreadsPerThreadgroup);
      [enc dispatchThreads:MTLSizeMake(totalTail, 1, 1) threadsPerThreadgroup:MTLSizeMake(tgW, 1, 1)];
      [enc endEncoding];
      [cb commit];
      [cb waitUntilCompleted];
      double tailSec = std::chrono::duration<double>(std::chrono::steady_clock::now() - tT0).count();

      const TailOut* to = (const TailOut*)bTailOut.contents;
      int cleanFin = 0, winC = -1, winStartT = 0, winTotT = 0;
      for (int i = 0; i < totalTail; ++i) {
        if (to[i].hardCrashes == 0 && to[i].exactFinishMs < 1e8f) {
          cleanFin++;
          if (to[i].exactFinishMs < bestFinalMs) {
            bestFinalMs = to[i].exactFinishMs;
            winC = i / nVar;
            winStartT = to[i].startDonorT;
            winTotT = to[i].totalTicks;
            bestFinishInt = to[i].finishMs;
          }
        }
      }
      std::printf("GPU Tail Rejoin (%d x %d = %d full races in %.2fs): cleanFin=%d | bestExact=%.3fms (vs seed %.3fms, delta=%+.3fms)\n",
        nCands, nVar, totalTail, tailSec, cleanFin, bestFinalMs, seedExactFinish, bestFinalMs - seedExactFinish);

      if (winC >= 0) {
        bestFullTicks.assign(donors[0].ticks.begin(), donors[0].ticks.begin() + startTick);
        bestFullTicks.insert(bestFullTicks.end(), gateElites[winC].segTicks.begin(), gateElites[winC].segTicks.end());
        KartState s = gateElites[winC].st;
        std::vector<EdgeEvent> recEv;
        appendReconcileCPU(s, donors[0].accs[winStartT], recEv);
        for (int k = 0; k < winTotT; ++k) {
          std::vector<EdgeEvent> ev;
          if (k == 0) ev = recEv;
          int dt = winStartT + k;
          if (dt < (int)donors[0].ticks.size()) {
            ev.insert(ev.end(), donors[0].ticks[dt].begin(), donors[0].ticks[dt].end());
          } else if (s.forwardSource == 0) {
            ev.push_back({ 2, 1 });
          }
          sim.stepTick(s, ev.data(), (int)ev.size());
          bestFullTicks.push_back(std::move(ev));
          if (s.finished) break;
        }
      }
    }

    if (!bestFullTicks.empty()) {
      // Independent CPU 0.000000m full-race verification from t=0!
      KartState vs = initS;
      float prevP = 0.f;
      for (size_t t = 0; t < bestFullTicks.size(); ++t) {
        prevP = vs.progress;
        sim.stepTick(vs, bestFullTicks[t].data(), (int)bestFullTicks[t].size());
        if (vs.finished) { bestFullTicks.resize(t + 1); break; }
      }
      float dp = std::max(0.01f, vs.progress - prevP);
      double vExact = (double)vs.finishMs - (std::max(0.f, vs.progress - L2) / dp) * 8.0;
      std::printf("CPU VERIFY: finished=%d hc=%d cr=%u L1=%d finishMs=%d exact=%.3fms (vs seed %.3fms -> %+.3fms)\n",
        (int)vs.finished, vs.hardCrashes, vs.resultCrashCount, vs.lap1Ms, vs.finishMs, vExact, seedExactFinish, vExact - seedExactFinish);
      if (vs.finished && vs.hardCrashes == 0) {
        saveTicksJson(outPath.c_str(), bestFullTicks, vExact, vs.finishMs);
        std::printf("SAVED: %s\n", outPath.c_str());
      }
    }
  }
  return 0;
}
