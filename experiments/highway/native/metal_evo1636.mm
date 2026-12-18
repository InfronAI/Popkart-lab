/**
 * metal_evo1636.mm — 4,096-Thread Apple M1 Pro Metal GPU 8ms Macro-Evolution
 * & Crash-Walking WR01/WR03 Corner Transplant Engine for stock-1636 (Light Knight Xun).
 *
 * ZERO 32ms quantization loss: operates directly on native 8ms edge streams!
 * Uses bit-exact (0.000000m) Metal GPU kernel `eval_window_batch` at ~10,000+ full races/s.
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
#include <vector>

using namespace sim1636;
using TickVec = std::vector<std::vector<EdgeEvent>>;

struct TrackHeader {
  int32_t nTris;
  int32_t minCX, minCY, gridW, gridH;
  int32_t nRoute;
  float trackLength;
  float pad;
};

struct AccSnapGPU {
  uint8_t leftHeld, rightHeld, rawDriftHeld;
  int8_t rawSteer;
  uint8_t forwardSource, pad0, pad1, pad2;
};

struct EvoParams {
  int32_t nCands;
  int32_t tStart;
  int32_t maxTicks;
  float L2;
  int32_t refStopTick;
  int32_t pad0, pad1, pad2;
};

struct EvoCandDesc {
  int32_t tickBase;
  int32_t nModTicks;
  int32_t evBase;
  int32_t tailStartT;
};

struct EvoOut {
  float exactFinishMs;
  float crashProgress;
  int32_t finishMs;
  int32_t lap1Ms;
  int32_t crashTick;
  int32_t totalTicks;
  float endSpeedKmh;
  int32_t endSl;
  Vec3 endPos;
  Vec3 endFwd;
  Vec3 endVel;
  float endElapsedMs;
  float endEx;
  int32_t endDr;
  float endGauge;
  int32_t endPhysState;
  float endB50;
  float endAngVy;
  float endB44;
  int32_t endStateRem;
};

struct Rng {
  uint64_t x = 0x9e3779b97f4a7c15ULL;
  inline uint64_t next() { x ^= x << 13; x ^= x >> 7; x ^= x << 17; return x; }
  inline int ri(int lo, int hi) { return lo + (int)(next() % (uint64_t)(hi - lo + 1)); }
  inline double u01() { return (next() >> 11) * (1.0 / 9007199254740992.0); }
};

static TickVec streamToVec(const TickStream& ts) {
  TickVec out(ts.nTicks);
  for (int t = 0; t < ts.nTicks; ++t) out[t].assign(ts.ev.data() + ts.off[t], ts.ev.data() + ts.off[t] + ts.cnt[t]);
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
  return { (uint8_t)s.leftHeld, (uint8_t)s.rightHeld, (uint8_t)s.rawDriftHeld, s.rawSteer, s.forwardSource, 0, 0, 0 };
}

static inline void appendReconcile(const KartState& cur, const AccSnapGPU& tgt, std::vector<EdgeEvent>& out) {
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

struct TraceInfo {
  std::vector<KartState> ckpts;
  std::vector<float> stations;
  std::vector<AccSnapGPU> accs;
  double exactFinishMs = 1e9;
  int finishMs = 0, lap1Ms = 0, hardCrashes = 0, usedTicks = 0;
  bool finished = false;
};

static TraceInfo traceFull(const Sim1636& sim, const KartState& initS, const TickVec& ticks, float L2) {
  TraceInfo tr;
  tr.ckpts.reserve(ticks.size() + 1);
  tr.stations.reserve(ticks.size());
  tr.accs.reserve(ticks.size());
  KartState s = initS;
  float prevP = 0.f;
  for (size_t t = 0; t < ticks.size(); ++t) {
    tr.ckpts.push_back(s);
    tr.stations.push_back(s.progress);
    tr.accs.push_back(snapAcc(s));
    prevP = s.progress;
    sim.stepTick(s, ticks[t].data(), (int)ticks[t].size());
    tr.usedTicks = (int)t + 1;
    if (s.finished) {
      tr.finished = true;
      tr.finishMs = s.finishMs;
      tr.lap1Ms = s.lap1Ms;
      tr.hardCrashes = s.hardCrashes;
      float dp = std::max(0.01f, s.progress - prevP);
      tr.exactFinishMs = (double)s.finishMs - (std::max(0.f, s.progress - L2) / dp) * 8.0;
      break;
    }
  }
  tr.hardCrashes = s.hardCrashes;
  return tr;
}

static int tickAtS(const std::vector<float>& st, float s) {
  auto it = std::lower_bound(st.begin(), st.end(), s);
  return std::clamp((int)(it - st.begin()), 0, (int)st.size() - 1);
}

// Structured 8ms macro-mutation directly on a TickVec window [0 .. modLen-1]!
static void mutateWindow(TickVec& w, int lo, int hi, int strength, Rng& rng) {
  int N = (int)w.size();
  lo = std::clamp(lo, 1, std::max(1, N - 3));
  hi = std::clamp(hi, lo + 1, std::max(lo + 1, N - 2));

  // Collect all active edges in [lo, hi]
  struct ERef { int t; int idx; EdgeEvent e; };
  std::vector<ERef> refs;
  for (int t = lo; t <= hi; ++t) {
    for (int j = 0; j < (int)w[t].size(); ++j) refs.push_back({ t, j, w[t][j] });
  }

  int op = rng.ri(0, 99);
  if (op < 45 && !refs.empty()) {
    // 1. Multi-edge coordinated shift (2..10 edges shifted by ±1..±strength!)
    int nMoves = rng.ri(1, std::min<int>(10, std::max(2, strength * 2)));
    for (int m = 0; m < nMoves; ++m) {
      int t = rng.ri(lo, hi);
      if (w[t].empty()) {
        // pick random existing edge
        const auto& r = refs[rng.ri(0, (int)refs.size() - 1)];
        t = r.t;
      }
      if (w[t].empty()) continue;
      int j = rng.ri(0, (int)w[t].size() - 1);
      EdgeEvent ev = w[t][j];
      int d = rng.ri(-strength, strength);
      if (d == 0) d = (rng.next() & 1) ? 1 : -1;
      int nt = std::clamp(t + d, 1, N - 2);
      if (nt != t) {
        w[t].erase(w[t].begin() + j);
        w[nt].push_back(ev);
      }
    }
  } else if (op < 65 && !refs.empty()) {
    // 2. Block-shift ALL edges in a random sub-window [a..b] by Δt!
    int span = rng.ri(12, std::min(120, hi - lo + 1));
    int a = rng.ri(lo, std::max(lo, hi - span));
    int b = std::min(hi, a + span);
    int d = rng.ri(-std::min(12, strength * 2), std::min(12, strength * 2));
    if (d == 0) d = (rng.next() & 1) ? 2 : -2;
    std::vector<std::pair<int, EdgeEvent>> moved;
    for (int t = a; t <= b; ++t) {
      for (auto e : w[t]) moved.push_back({ std::clamp(t + d, 1, N - 2), e });
      w[t].clear();
    }
    for (auto& mv : moved) w[mv.first].push_back(mv.second);
  } else if (op < 85) {
    // 3. Insert 1..3 clean steer/drift micro-pulses (crucial for dodging walls & crash-walking!)
    int nPulses = rng.ri(1, 3);
    for (int p = 0; p < nPulses; ++p) {
      int t = rng.ri(lo, std::max(lo, hi - 8));
      int dur = rng.ri(1, std::min(18, hi - t));
      int r = rng.ri(0, 9);
      uint8_t act = (r < 4) ? 0 : ((r < 8) ? 1 : 4);
      w[t].push_back({ act, 1 });
      w[std::min(N - 2, t + dur)].push_back({ act, 0 });
    }
  } else if (op < 94) {
    // 4. Insert short-boost tap {2:1} or nitro pulse {5:1,5:0} or EX pulse {8:1,8:0}
    int t = rng.ri(lo, hi);
    int k = rng.ri(0, 2);
    if (k == 0) w[t].push_back({ 2, 1 });
    else if (k == 1) { w[t].push_back({ 5, 1 }); w[t].push_back({ 5, 0 }); }
    else { w[t].push_back({ 8, 1 }); w[t].push_back({ 8, 0 }); }
  } else if (!refs.empty()) {
    // 5. Delete a drift or steer pair inside [lo, hi] (tests eliminating unnecessary drifts!)
    const auto& r = refs[rng.ri(0, (int)refs.size() - 1)];
    uint8_t act = r.e.action;
    int t1 = r.t, t2 = -1;
    if (r.e.down == 1) {
      for (int t = t1 + 1; t <= std::min(N - 2, t1 + 90); ++t) {
        for (int j = 0; j < (int)w[t].size(); ++j) {
          if (w[t][j].action == act && w[t][j].down == 0) { t2 = t; w[t].erase(w[t].begin() + j); break; }
        }
        if (t2 >= 0) break;
      }
      if (t2 >= 0) {
        for (int j = 0; j < (int)w[t1].size(); ++j) {
          if (w[t1][j].action == act && w[t1][j].down == 1) { w[t1].erase(w[t1].begin() + j); break; }
        }
      }
    }
  }
}

struct GPUEngine {
  id<MTLDevice> dev;
  id<MTLCommandQueue> queue;
  id<MTLComputePipelineState> psoEvo;
  id<MTLBuffer> bTh, bTun, bTris, bCellOff, bCellCnt, bFlatTris, bRoute;

  void init(const Sim1636& sim) {
    dev = MTLCreateSystemDefaultDevice();
    NSError* err = nil;
    NSURL* url = [NSURL fileURLWithPath:@"experiments/highway/native/sim1636.metallib"];
    id<MTLLibrary> lib = [dev newLibraryWithURL:url error:&err];
    if (!lib) { std::fprintf(stderr, "metallib error: %s\n", err.localizedDescription.UTF8String); std::exit(1); }
    psoEvo = [dev newComputePipelineStateWithFunction:[lib newFunctionWithName:@"eval_window_batch"] error:&err];
    queue = [dev newCommandQueue];
    auto mk = [&](const void* p, size_t n) { return [dev newBufferWithBytes:p length:std::max<size_t>(n, 16) options:MTLResourceStorageModeShared]; };
    TrackHeader th{ (int32_t)sim.track.tris.size(), sim.track.minCX, sim.track.minCY, sim.track.gridW, sim.track.gridH, (int32_t)sim.track.route.size(), sim.track.trackLength, 0.f };
    bTh = mk(&th, sizeof(th));
    bTun = mk(&sim.tun, sizeof(sim.tun));
    bTris = mk(sim.track.tris.data(), sim.track.tris.size() * sizeof(Triangle));
    bCellOff = mk(sim.track.cellOffsets.data(), sim.track.cellOffsets.size() * sizeof(int32_t));
    bCellCnt = mk(sim.track.cellCounts.data(), sim.track.cellCounts.size() * sizeof(int32_t));
    bFlatTris = mk(sim.track.flatTris.data(), sim.track.flatTris.size() * sizeof(int32_t));
    bRoute = mk(sim.track.route.data(), sim.track.route.size() * sizeof(RoutePt));
  }

  std::vector<EvoOut> evalBatch(
      const KartState& startState, int tStart, float L2,
      const std::vector<TickVec>& modWindows, const std::vector<int>& tailStarts,
      const TickVec& seedTicks, const std::vector<AccSnapGPU>& seedAccs, int refStopTick = 0) {
    int nCands = (int)modWindows.size();
    // Flatten seed
    int32_t sN = (int32_t)seedTicks.size();
    std::vector<int32_t> sOff(sN), sCnt(sN);
    std::vector<EdgeEvent> sEv;
    int32_t totS = 0;
    for (int i = 0; i < sN; ++i) { sOff[i] = totS; sCnt[i] = (int32_t)seedTicks[i].size(); totS += sCnt[i]; sEv.insert(sEv.end(), seedTicks[i].begin(), seedTicks[i].end()); }

    // Flatten candidates
    std::vector<EvoCandDesc> descs(nCands);
    std::vector<int32_t> cOff, cCnt;
    std::vector<EdgeEvent> cEv;
    size_t estTicks = 0;
    for (const auto& w : modWindows) estTicks += w.size();
    cOff.reserve(estTicks); cCnt.reserve(estTicks); cEv.reserve(estTicks / 2 + 64);

    for (int i = 0; i < nCands; ++i) {
      const auto& w = modWindows[i];
      descs[i].tickBase = (int32_t)cOff.size();
      descs[i].nModTicks = (int32_t)w.size();
      descs[i].evBase = (int32_t)cEv.size();
      descs[i].tailStartT = tailStarts[i];
      int32_t localO = 0;
      for (const auto& tk : w) {
        cOff.push_back(localO);
        cCnt.push_back((int32_t)tk.size());
        localO += (int32_t)tk.size();
        cEv.insert(cEv.end(), tk.begin(), tk.end());
      }
    }

    auto mk = [&](const void* p, size_t n) { return [dev newBufferWithBytes:p length:std::max<size_t>(n, 16) options:MTLResourceStorageModeShared]; };
    id<MTLBuffer> bStart = mk(&startState, sizeof(KartState));
    id<MTLBuffer> bDescs = mk(descs.data(), descs.size() * sizeof(EvoCandDesc));
    id<MTLBuffer> bCOff = mk(cOff.data(), cOff.size() * sizeof(int32_t));
    id<MTLBuffer> bCCnt = mk(cCnt.data(), cCnt.size() * sizeof(int32_t));
    id<MTLBuffer> bCEv = mk(cEv.data(), cEv.size() * sizeof(EdgeEvent));
    id<MTLBuffer> bSOff = mk(sOff.data(), sOff.size() * sizeof(int32_t));
    id<MTLBuffer> bSCnt = mk(sCnt.data(), sCnt.size() * sizeof(int32_t));
    id<MTLBuffer> bSEv = mk(sEv.data(), sEv.size() * sizeof(EdgeEvent));
    id<MTLBuffer> bSAcc = mk(seedAccs.data(), seedAccs.size() * sizeof(AccSnapGPU));
    id<MTLBuffer> bSN = mk(&sN, sizeof(int32_t));
    EvoParams ep{ nCands, tStart, 12000 - tStart, L2, refStopTick, 0, 0, 0 };
    id<MTLBuffer> bEP = mk(&ep, sizeof(ep));
    id<MTLBuffer> bOut = [dev newBufferWithLength:(size_t)nCands * sizeof(EvoOut) options:MTLResourceStorageModeShared];

    id<MTLCommandBuffer> cb = [queue commandBuffer];
    id<MTLComputeCommandEncoder> enc = [cb computeCommandEncoder];
    [enc setComputePipelineState:psoEvo];
    [enc setBuffer:bTh offset:0 atIndex:0];
    [enc setBuffer:bTun offset:0 atIndex:1];
    [enc setBuffer:bTris offset:0 atIndex:2];
    [enc setBuffer:bCellOff offset:0 atIndex:3];
    [enc setBuffer:bCellCnt offset:0 atIndex:4];
    [enc setBuffer:bFlatTris offset:0 atIndex:5];
    [enc setBuffer:bRoute offset:0 atIndex:6];
    [enc setBuffer:bStart offset:0 atIndex:7];
    [enc setBuffer:bDescs offset:0 atIndex:8];
    [enc setBuffer:bCOff offset:0 atIndex:9];
    [enc setBuffer:bCCnt offset:0 atIndex:10];
    [enc setBuffer:bCEv offset:0 atIndex:11];
    [enc setBuffer:bSOff offset:0 atIndex:12];
    [enc setBuffer:bSCnt offset:0 atIndex:13];
    [enc setBuffer:bSEv offset:0 atIndex:14];
    [enc setBuffer:bSAcc offset:0 atIndex:15];
    [enc setBuffer:bSN offset:0 atIndex:16];
    [enc setBuffer:bEP offset:0 atIndex:17];
    [enc setBuffer:bOut offset:0 atIndex:18];
    NSUInteger tgW = std::min<NSUInteger>(64, psoEvo.maxTotalThreadsPerThreadgroup);
    [enc dispatchThreads:MTLSizeMake(nCands, 1, 1) threadsPerThreadgroup:MTLSizeMake(tgW, 1, 1)];
    [enc endEncoding];
    [cb commit];
    [cb waitUntilCompleted];

    std::vector<EvoOut> res(nCands);
    std::memcpy(res.data(), bOut.contents, (size_t)nCands * sizeof(EvoOut));
    return res;
  }
};

// Reconstruct full TickVec from prefix[0..tStart) + modWin + reconciled seed tail[tailStartT..]
static TickVec assembleFull(
    const Sim1636& sim, const KartState& startS, const TickVec& seedTicks,
    const std::vector<AccSnapGPU>& seedAccs, int tStart, const TickVec& modWin, int tailStartT) {
  TickVec full(seedTicks.begin(), seedTicks.begin() + tStart);
  KartState s = startS;
  for (const auto& tk : modWin) {
    sim.stepTick(s, tk.data(), (int)tk.size());
    full.push_back(tk);
    if (s.finished) return full;
  }
  if (tailStartT >= 0 && tailStartT < (int)seedTicks.size()) {
    std::vector<EdgeEvent> rec;
    appendReconcile(s, seedAccs[tailStartT], rec);
    for (int dt = tailStartT; dt < (int)seedTicks.size() + 300; ++dt) {
      std::vector<EdgeEvent> ev;
      if (dt == tailStartT) ev = rec;
      if (dt < (int)seedTicks.size()) ev.insert(ev.end(), seedTicks[dt].begin(), seedTicks[dt].end());
      else if (s.forwardSource == 0) ev.push_back({ 2, 1 });
      sim.stepTick(s, ev.data(), (int)ev.size());
      full.push_back(std::move(ev));
      if (s.finished) break;
    }
  }
  return full;
}

int main(int argc, char** argv) {
  @autoreleasepool {
    std::string seedPath = "experiments/highway/native/wr00_ticks.bin";
    std::string donorPath = "";
    std::string lockPath = "";
    std::string outPath = "experiments/highway/native/out_metal_evo.trajectory.json";
    float sA = 2500.f, sB = 3000.f;
    int B = 2048, maxGens = 120;
    double sweepSecs = 0.0;

    for (int i = 1; i < argc; ++i) {
      std::string a = argv[i];
      if (a == "--seed" && i + 1 < argc) seedPath = argv[++i];
      else if (a == "--transplant" && i + 3 < argc) {
        donorPath = argv[++i]; sA = std::stof(argv[++i]); sB = std::stof(argv[++i]);
      }
      else if (a == "--lock-splice" && i + 3 < argc) {
        lockPath = argv[++i]; sA = std::stof(argv[++i]); sB = std::stof(argv[++i]);
      }
      else if (a == "--macro-sweep" && i + 1 < argc) sweepSecs = std::stod(argv[++i]);
      else if (a == "--B" && i + 1 < argc) B = std::stoi(argv[++i]);
      else if (a == "--gens" && i + 1 < argc) maxGens = std::stoi(argv[++i]);
      else if (a == "--out" && i + 1 < argc) outPath = argv[++i];
    }

    Sim1636 sim; KartState initS{}; std::vector<RefCheck> checks;
    if (!sim.track.loadGeoBin("experiments/highway/native/village_R01_geo.bin") ||
        !loadSceneMeta("experiments/highway/native/scene_meta.bin", sim, initS, checks)) {
      std::fprintf(stderr, "Failed to load track/scene_meta\n");
      return 1;
    }
    const float L2 = sim.track.trackLength * 2.f;

    TickStream seedTS;
    if (!seedTS.load(seedPath.c_str())) { std::fprintf(stderr, "Failed to load seed\n"); return 1; }
    TickVec seedTicks = streamToVec(seedTS);
    TraceInfo seedTr = traceFull(sim, initS, seedTicks, L2);
    seedTicks.resize(seedTr.usedTicks);

    GPUEngine gpu;
    gpu.init(sim);
    Rng rng{ 0x123456789abcdef1ULL ^ (uint64_t)(sA * 100.f) };

    std::printf("Metal Evo1636 | seed=%s (exact=%.3fms L1=%d) | B=%d\n",
      seedPath.c_str(), seedTr.exactFinishMs, seedTr.lap1Ms, B);

    // =========================================================================
    // MODE 0: 3-Stage State-Locking Exact-Seam GPU Donor Splice Healer!
    // =========================================================================
    if (!lockPath.empty()) {
      TickStream dTS;
      if (!dTS.load(lockPath.c_str())) { std::fprintf(stderr, "Failed to load donor %s\n", lockPath.c_str()); return 1; }
      TickVec dTicks = streamToVec(dTS);
      TraceInfo dTr = traceFull(sim, initS, dTicks, L2);

      auto stateDist = [&](const EvoOut& o, const KartState& tgt, float timeWeight, float refMs) -> float {
        if (o.crashTick < 999000) return 1e6f - o.crashProgress;
        float dp = std::hypot(o.endPos.x - tgt.pos.x, o.endPos.z - tgt.pos.z);
        float dot = std::clamp(o.endFwd.x * tgt.forward.x + o.endFwd.z * tgt.forward.z, -1.f, 1.f);
        float dyaw = std::acos(dot) * 57.2958f; // degrees
        float dv = std::hypot(o.endVel.x - tgt.vel.x, o.endVel.z - tgt.vel.z) * 3.6f; // km/h
        int tgtSl = (tgt.speedSlots[0] == 6 ? 1 : 0) + (tgt.speedSlots[1] == 6 ? 1 : 0);
        float dSl = (float)std::abs(o.endSl - tgtSl) * 8.f;
        float dG = std::fabs(o.endGauge - tgt.committedGauge) / 430.f; // 0..10 scale
        float dSt = (o.endPhysState != tgt.physicsState) ? 3.f : 0.f;
        float dms = o.endElapsedMs - refMs;
        return dp * 15.f + dyaw * 3.5f + dv * 0.55f + dSl + dG + dSt + dms * timeWeight;
      };

      int tEntryStart = (sA < 75.f) ? 0 : std::max(1, tickAtS(seedTr.stations, sA - 65.f));
      int sInT = (sA < 75.f) ? 0 : tickAtS(seedTr.stations, sA);
      int dInT = (sA < 75.f) ? 0 : tickAtS(dTr.stations, sA);
      int dOutT = tickAtS(dTr.stations, sB);
      int sOutT = tickAtS(seedTr.stations, sB);
      int sLockT = std::min((int)seedTicks.size() - 50, tickAtS(seedTr.stations, sB + 75.f));
      const KartState& tgtIn = dTr.ckpts[dInT];
      const KartState& tgtOut = seedTr.ckpts[sLockT];

      std::printf("=== 3-Stage State-Locking Splice: %s [%.0fm..%.0fm] -> lock@%.0fm ===\n",
        lockPath.c_str(), sA, sB, seedTr.stations[sLockT]);
      std::printf("  Stage 1: Entry Bridge t=[%d..%d] (%d ticks) -> lock onto donor@t=%d (pos %.2f,%.2f v=%.1f)\n",
        tEntryStart, sInT, sInT - tEntryStart, dInT, tgtIn.pos.x, tgtIn.pos.z, tgtIn.cachedDisplaySpeedKmh);

      // STAGE 1: Evolve entry bridge to match donor's 6D state at sA (skipped if starting from t=0)!
      std::vector<TickVec> s1Elites = { TickVec(seedTicks.begin() + tEntryStart, seedTicks.begin() + sInT) };
      TickVec bestEntry = s1Elites[0];
      float bestS1 = 1e9f;
      for (int gen = 1; gen <= (sInT > tEntryStart ? 55 : 0); ++gen) {
        std::vector<TickVec> batch; batch.reserve(B);
        std::vector<int> tails(B, -1);
        for (int i = 0; i < B; ++i) {
          TickVec w = s1Elites[i % s1Elites.size()];
          if (i >= (int)s1Elites.size()) {
            // Optionally vary bridge length by ±1..±2 ticks to match exact longitudinal station!
            if (rng.ri(0, 3) == 0) {
              int dl = rng.ri(-2, 2);
              if (dl > 0 && (int)w.size() < (sInT - tEntryStart) + 12) {
                for (int k = 0; k < dl; ++k) w.push_back({});
              } else if (dl < 0 && (int)w.size() > std::max(15, (sInT - tEntryStart) - 12)) {
                w.resize((int)w.size() + dl);
              }
            }
            mutateWindow(w, 1, (int)w.size() - 2, rng.ri(1, 5), rng);
          }
          batch.push_back(std::move(w));
        }
        auto outs = gpu.evalBatch(seedTr.ckpts[tEntryStart], tEntryStart, L2, batch, tails, seedTicks, seedTr.accs);
        std::vector<int> ord(B); for (int i = 0; i < B; ++i) ord[i] = i;
        std::vector<float> sc(B);
        float refInMs = (float)(sInT * 8);
        for (int i = 0; i < B; ++i) sc[i] = stateDist(outs[i], tgtIn, 0.02f, refInMs);
        std::sort(ord.begin(), ord.end(), [&](int a, int b) { return sc[a] < sc[b]; });
        if (sc[ord[0]] < bestS1) { bestS1 = sc[ord[0]]; bestEntry = batch[ord[0]]; }
        s1Elites.clear();
        for (int i = 0; i < std::min(12, B); ++i) s1Elites.push_back(batch[ord[i]]);
        if (gen == 1 || gen == 20 || gen == 55) {
          const auto& o = outs[ord[0]];
          float dp = std::hypot(o.endPos.x - tgtIn.pos.x, o.endPos.z - tgtIn.pos.z);
          float dy = std::acos(std::clamp(o.endFwd.x*tgtIn.forward.x + o.endFwd.z*tgtIn.forward.z, -1.f, 1.f)) * 57.2958f;
          float dv = std::hypot(o.endVel.x - tgtIn.vel.x, o.endVel.z - tgtIn.vel.z) * 3.6f;
          std::printf("    [S1 Gen %2d] score=%.2f | dPos=%.3fm dYaw=%.2fdeg dVel=%.2fkm/h dt=%+.1fms\n",
            gen, sc[ord[0]], dp, dy, dv, o.endElapsedMs - refInMs);
        }
      }

      // Compute exact state after bestEntry, reconcile into donor[dInT..dOutT], then append seed[sOutT..sLockT]!
      KartState postEntry = seedTr.ckpts[tEntryStart];
      for (const auto& tk : bestEntry) sim.stepTick(postEntry, tk.data(), (int)tk.size());
      TickVec donorCore;
      {
        std::vector<EdgeEvent> ev0;
        appendReconcile(postEntry, dTr.accs[dInT], ev0);
        ev0.insert(ev0.end(), dTicks[dInT].begin(), dTicks[dInT].end());
        donorCore.push_back(std::move(ev0));
        for (int t = dInT + 1; t <= dOutT && t < (int)dTicks.size(); ++t) donorCore.push_back(dTicks[t]);
      }
      // Run donorCore on CPU to check survival & exit state
      KartState postDonor = postEntry;
      int coreCrash = 0;
      for (const auto& tk : donorCore) {
        sim.stepTick(postDonor, tk.data(), (int)tk.size());
        if (postDonor.hardCrashes > postEntry.hardCrashes) { coreCrash = 1; break; }
      }
      std::printf("  After Donor Core [dIn=%d..dOut=%d]: crash=%d prog=%.1fm (tgt=%.1fm) dt_vs_seed=%+.1fms v=%.1f (seed=%.1f) sl=%d (seed=%d) ex=%.1f%% (seed=%.1f%%)\n",
        dInT, dOutT, coreCrash, postDonor.progress, seedTr.stations[sOutT],
        (float)postDonor.elapsedMs - (float)(sOutT * 8), postDonor.cachedDisplaySpeedKmh, seedTr.ckpts[sOutT].cachedDisplaySpeedKmh,
        (postDonor.speedSlots[0]==6)+(postDonor.speedSlots[1]==6), (seedTr.ckpts[sOutT].speedSlots[0]==6)+(seedTr.ckpts[sOutT].speedSlots[1]==6),
        postDonor.instantGauge/10.4f, seedTr.ckpts[sOutT].instantGauge/10.4f);

      // STAGE 2: Evolve (Entry + DonorCore + ExitBridge) to lock onto seedTr.ckpts[sLockT] while keeping time gain!
      TickVec baseS2 = bestEntry;
      int donorStartOff = (int)baseS2.size();
      baseS2.insert(baseS2.end(), donorCore.begin(), donorCore.end());
      int exitStartOff = (int)baseS2.size();
      {
        std::vector<EdgeEvent> ev0;
        appendReconcile(postDonor, seedTr.accs[sOutT], ev0);
        ev0.insert(ev0.end(), seedTicks[sOutT].begin(), seedTicks[sOutT].end());
        baseS2.push_back(std::move(ev0));
        for (int t = sOutT + 1; t < sLockT; ++t) baseS2.push_back(seedTicks[t]);
      }

      std::vector<TickVec> s2Elites = { baseS2 };
      TickVec bestS2Win = baseS2;
      float bestS2Sc = 1e9f;
      float refLockMs = (float)(sLockT * 8);
      for (int gen = 1; gen <= 75; ++gen) {
        std::vector<TickVec> batch; batch.reserve(B);
        std::vector<int> tails(B, -1);
        for (int i = 0; i < B; ++i) {
          TickVec w = s2Elites[i % s2Elites.size()];
          if (i >= (int)s2Elites.size()) {
            if (rng.ri(0, 3) == 0) {
              int dl = rng.ri(-2, 2);
              if (dl > 0 && (int)w.size() < (int)baseS2.size() + 18) for (int k = 0; k < dl; ++k) w.push_back({});
              else if (dl < 0 && (int)w.size() > std::max(exitStartOff + 15, (int)baseS2.size() - 18)) w.resize((int)w.size() + dl);
            }
            // Mutate exit bridge (70%) OR last part of donor/whole window (30%) if core crashed!
            int lo = (coreCrash || rng.ri(0, 3) == 0) ? std::max(1, donorStartOff - 20) : std::max(1, exitStartOff - 30);
            mutateWindow(w, lo, (int)w.size() - 2, rng.ri(1, 5), rng);
          }
          batch.push_back(std::move(w));
        }
        auto outs = gpu.evalBatch(seedTr.ckpts[tEntryStart], tEntryStart, L2, batch, tails, seedTicks, seedTr.accs);
        std::vector<int> ord(B); for (int i = 0; i < B; ++i) ord[i] = i;
        std::vector<float> sc(B);
        for (int i = 0; i < B; ++i) sc[i] = stateDist(outs[i], tgtOut, 0.04f, refLockMs);
        std::sort(ord.begin(), ord.end(), [&](int a, int b) { return sc[a] < sc[b]; });
        if (sc[ord[0]] < bestS2Sc) { bestS2Sc = sc[ord[0]]; bestS2Win = batch[ord[0]]; }
        s2Elites.clear();
        for (int i = 0; i < std::min(16, B); ++i) s2Elites.push_back(batch[ord[i]]);
        if (gen == 1 || gen == 25 || gen == 50 || gen == 75) {
          const auto& o = outs[ord[0]];
          float dp = std::hypot(o.endPos.x - tgtOut.pos.x, o.endPos.z - tgtOut.pos.z);
          float dy = std::acos(std::clamp(o.endFwd.x*tgtOut.forward.x + o.endFwd.z*tgtOut.forward.z, -1.f, 1.f)) * 57.2958f;
          float dv = std::hypot(o.endVel.x - tgtOut.vel.x, o.endVel.z - tgtOut.vel.z) * 3.6f;
          std::printf("    [S2 Gen %2d] score=%.2f | crash=%d dPos=%.3fm dYaw=%.2fdeg dVel=%.2fkm/h dt_vs_seed=%+.1fms\n",
            gen, sc[ord[0]], (o.crashTick < 999000), dp, dy, dv, o.endElapsedMs - refLockMs);
        }
      }

      // STAGE 3: Full 2-lap closure + polish starting from ALL 16 Stage-2 locked elites!
      std::printf("  Stage 3: Full 2-Lap Closure & Polish (tEntryStart=%d -> finish, tailStart=%d)\n", tEntryStart, sLockT);
      struct S3El { TickVec win; int tailT; EvoOut out; };
      std::vector<S3El> s3Elites;
      double bestFinal = 1e9;
      S3El bestS3{};
      {
        std::vector<TickVec> batch; std::vector<int> tails;
        for (const auto& w : s2Elites) {
          for (int dt = -6; dt <= 6; ++dt) { batch.push_back(w); tails.push_back(std::clamp(sLockT + dt, 1, (int)seedTicks.size() - 1)); }
        }
        auto outs = gpu.evalBatch(seedTr.ckpts[tEntryStart], tEntryStart, L2, batch, tails, seedTicks, seedTr.accs);
        std::vector<int> ord(batch.size()); for (size_t i = 0; i < batch.size(); ++i) ord[i] = (int)i;
        std::sort(ord.begin(), ord.end(), [&](int a, int b) {
          bool aF = outs[a].exactFinishMs < 1e8f, bF = outs[b].exactFinishMs < 1e8f;
          if (aF != bF) return aF;
          if (aF) return outs[a].exactFinishMs < outs[b].exactFinishMs;
          return outs[a].crashProgress > outs[b].crashProgress;
        });
        int cCnt = 0; for (auto& o : outs) if (o.exactFinishMs < 1e8f) cCnt++;
        std::printf("    [S3 Init] clean=%d/%zu | topProg=%.1fm | bestExact=%.3fms (%+.3fms)\n",
          cCnt, batch.size(), outs[ord[0]].crashProgress,
          outs[ord[0]].exactFinishMs < 1e8f ? outs[ord[0]].exactFinishMs : 0.0,
          outs[ord[0]].exactFinishMs < 1e8f ? outs[ord[0]].exactFinishMs - seedTr.exactFinishMs : 0.0);
        if (outs[ord[0]].exactFinishMs < bestFinal) { bestFinal = outs[ord[0]].exactFinishMs; bestS3 = { batch[ord[0]], tails[ord[0]], outs[ord[0]] }; }
        for (int i = 0; i < std::min<int>(12, (int)ord.size()); ++i) s3Elites.push_back({ batch[ord[i]], tails[ord[i]], outs[ord[i]] });
      }
      // Run 70 gens of Stage 3 full-race GPU evolution (with paced crash-extension so downstream hairpins are healed cleanly!)
      for (int gen = 1; gen <= 70; ++gen) {
        for (auto& el : s3Elites) {
          if (el.out.exactFinishMs > 1e8f && el.out.crashTick < 999000) {
            int relCrash = el.out.crashTick - tEntryStart;
            int needLen = std::min((int)seedTicks.size() - tEntryStart, std::min(3500, relCrash + 30));
            if (needLen > (int)el.win.size() && el.tailT >= 0) {
              KartState cs = seedTr.ckpts[tEntryStart];
              for (const auto& tk : el.win) sim.stepTick(cs, tk.data(), (int)tk.size());
              int add = needLen - (int)el.win.size();
              for (int k = 0; k < add; ++k) {
                int dt = el.tailT + k;
                std::vector<EdgeEvent> ev;
                if (k == 0 && dt < (int)seedTr.accs.size()) appendReconcile(cs, seedTr.accs[dt], ev);
                if (dt < (int)seedTicks.size()) ev.insert(ev.end(), seedTicks[dt].begin(), seedTicks[dt].end());
                sim.stepTick(cs, ev.data(), (int)ev.size());
                el.win.push_back(std::move(ev));
              }
              el.tailT = std::min((int)seedTicks.size() - 1, el.tailT + add);
            }
          }
        }
        std::vector<TickVec> batch; batch.reserve(B);
        std::vector<int> tails; tails.reserve(B);
        for (int i = 0; i < B; ++i) {
          const auto& par = s3Elites[i % s3Elites.size()];
          TickVec w = par.win; int tt = par.tailT;
          if (i >= (int)s3Elites.size()) {
            if (par.out.exactFinishMs > 1e8f) {
              int relC = std::clamp(par.out.crashTick - tEntryStart, 10, (int)w.size() - 2);
              int lo = (rng.ri(0, 3) == 0) ? std::max(1, exitStartOff - 40) : std::max(1, relC - rng.ri(60, 220));
              int hi = std::min((int)w.size() - 2, relC - 2);
              mutateWindow(w, lo, hi, rng.ri(1, 4), rng);
            } else {
              mutateWindow(w, 1, (int)w.size() - 2, rng.ri(1, 3), rng);
            }
            if (rng.ri(0, 4) == 0) tt = std::clamp(tt + rng.ri(-3, 3), 1, (int)seedTicks.size() - 1);
          }
          batch.push_back(std::move(w)); tails.push_back(tt);
        }
        auto outs = gpu.evalBatch(seedTr.ckpts[tEntryStart], tEntryStart, L2, batch, tails, seedTicks, seedTr.accs);
        std::vector<int> ord(B); for (int i = 0; i < B; ++i) ord[i] = i;
        auto paceScore = [&](const EvoOut& o) -> float {
          int stT = std::clamp(o.crashTick, 0, (int)seedTr.stations.size() - 1);
          float leadM = o.crashProgress - seedTr.stations[stT]; // >0 means FASTER than seed!
          if (leadM < -10.f) return o.crashProgress - 2000.f; // forbid slow crawling!
          return o.crashProgress + std::min(3.f, leadM) * 0.8f;
        };
        std::sort(ord.begin(), ord.end(), [&](int a, int b) {
          bool aF = outs[a].exactFinishMs < 1e8f, bF = outs[b].exactFinishMs < 1e8f;
          if (aF != bF) return aF;
          if (aF) return outs[a].exactFinishMs < outs[b].exactFinishMs;
          return paceScore(outs[a]) > paceScore(outs[b]);
        });
        int cCnt = 0; for (auto& o : outs) if (o.exactFinishMs < 1e8f) cCnt++;
        if (outs[ord[0]].exactFinishMs < bestFinal) { bestFinal = outs[ord[0]].exactFinishMs; bestS3 = { batch[ord[0]], tails[ord[0]], outs[ord[0]] }; }
        s3Elites.clear();
        for (int i = 0; i < std::min(12, B); ++i) s3Elites.push_back({ batch[ord[i]], tails[ord[i]], outs[ord[i]] });
        if (gen == 1 || gen % 10 == 0 || gen == 70 || (cCnt > 0 && bestFinal < seedTr.exactFinishMs)) {
          std::printf("    [S3 Gen %2d] clean=%4d/%d | topProg=%7.1fm (crashT=%5d) | bestExact=%9.3fms (%+7.3fms)\n",
            gen, cCnt, B, s3Elites[0].out.crashProgress, s3Elites[0].out.crashTick,
            bestFinal < 1e8 ? bestFinal : 0.0, bestFinal < 1e8 ? bestFinal - seedTr.exactFinishMs : 0.0);
          std::fflush(stdout);
        }
      }
      if (bestFinal < 1e8) {
        TickVec full = assembleFull(sim, seedTr.ckpts[tEntryStart], seedTicks, seedTr.accs, tEntryStart, bestS3.win, bestS3.tailT);
        TraceInfo ver = traceFull(sim, initS, full, L2);
        std::printf("CPU VERIFY LOCK-SPLICE: fin=%d hc=%d L1=%d finishMs=%d exact=%.3fms (vs seed %.3fms -> %+.3fms)\n",
          (int)ver.finished, ver.hardCrashes, ver.lap1Ms, ver.finishMs, ver.exactFinishMs, seedTr.exactFinishMs, ver.exactFinishMs - seedTr.exactFinishMs);
        if (ver.finished && ver.hardCrashes == 0) {
          full.resize(ver.usedTicks);
          saveTicksJson(outPath.c_str(), full, ver.exactFinishMs, ver.finishMs);
          std::printf("SAVED: %s\n", outPath.c_str());
        }
      }
      return 0;
    }

    // =========================================================================
    // MODE 1: Crash-Walking Donor Corner Transplant!
    // =========================================================================
    if (!donorPath.empty()) {
      TickStream dTS;
      if (!dTS.load(donorPath.c_str())) { std::fprintf(stderr, "Failed to load donor %s\n", donorPath.c_str()); return 1; }
      TickVec dTicks = streamToVec(dTS);
      TraceInfo dTr = traceFull(sim, initS, dTicks, L2);

      int sStartT = std::max(1, tickAtS(seedTr.stations, sA) - 40);
      int sInT = tickAtS(seedTr.stations, sA);
      int sOutT = tickAtS(seedTr.stations, sB);
      int dInT = tickAtS(dTr.stations, sA);
      int dOutT = tickAtS(dTr.stations, sB);

      // Build initial transplanted window from sStartT..end of donor segment + reconciled exit!
      TickVec initWin;
      for (int t = sStartT; t < sInT; ++t) initWin.push_back(seedTicks[t]);
      // Reconcile into donor at sInT
      {
        std::vector<EdgeEvent> ev;
        appendReconcile(seedTr.ckpts[sInT], dTr.accs[dInT], ev);
        ev.insert(ev.end(), dTicks[dInT].begin(), dTicks[dInT].end());
        initWin.push_back(std::move(ev));
      }
      for (int t = dInT + 1; t <= dOutT && t < (int)dTicks.size(); ++t) initWin.push_back(dTicks[t]);
      int initTailT = sOutT;
      std::printf("Transplant %s [%.0fm..%.0fm]: seed[%d..%d] (%d ticks) <- donor[%d..%d] (%d ticks, Δ=%+d ticks)\n",
        donorPath.c_str(), sA, sB, sInT, sOutT, sOutT - sInT, dInT, dOutT, dOutT - dInT, (dOutT - dInT) - (sOutT - sInT));

      struct Elite {
        TickVec win;
        int tailT;
        EvoOut out;
      };
      std::vector<Elite> elites;
      // Evaluate initial transplant with ±12 tailStartT offsets!
      {
        std::vector<TickVec> batch(25, initWin);
        std::vector<int> tails(25);
        for (int i = 0; i < 25; ++i) tails[i] = std::clamp(initTailT + (i - 12), 1, (int)seedTicks.size() - 1);
        auto outs = gpu.evalBatch(seedTr.ckpts[sStartT], sStartT, L2, batch, tails, seedTicks, seedTr.accs);
        int bi = 0;
        for (int i = 1; i < 25; ++i) {
          bool iFin = outs[i].exactFinishMs < 1e8f, bFin = outs[bi].exactFinishMs < 1e8f;
          if ((iFin && (!bFin || outs[i].exactFinishMs < outs[bi].exactFinishMs)) ||
              (!iFin && !bFin && outs[i].crashProgress > outs[bi].crashProgress)) bi = i;
        }
        elites.push_back({ batch[bi], tails[bi], outs[bi] });
        std::printf("  Init transplant: crashT=%d prog=%.1fm exact=%.3fms (tailT=%d)\n",
          outs[bi].crashTick, outs[bi].crashProgress, outs[bi].exactFinishMs, tails[bi]);
      }

      double bestCleanMs = 1e9;
      Elite bestClean{};
      auto t0 = std::chrono::steady_clock::now();

      for (int gen = 1; gen <= maxGens; ++gen) {
        // Check if current best elite crashed AFTER its modWin -> extend modWin to cover [crashTick - 200 .. crashTick + 40]!
        for (auto& el : elites) {
          if (el.out.exactFinishMs > 1e8f && el.out.crashTick < 999000) {
            int relCrash = el.out.crashTick - sStartT;
            int needLen = std::min((int)seedTicks.size() - sStartT, relCrash + 40);
            if (needLen > (int)el.win.size() && el.tailT >= 0) {
              // Append exact reconciled seed ticks into el.win so mutations can dodge the upcoming wall!
              KartState cs = seedTr.ckpts[sStartT];
              for (const auto& tk : el.win) sim.stepTick(cs, tk.data(), (int)tk.size());
              int add = needLen - (int)el.win.size();
              for (int k = 0; k < add; ++k) {
                int dt = el.tailT + k;
                std::vector<EdgeEvent> ev;
                if (k == 0 && dt < (int)seedTr.accs.size()) appendReconcile(cs, seedTr.accs[dt], ev);
                if (dt < (int)seedTicks.size()) ev.insert(ev.end(), seedTicks[dt].begin(), seedTicks[dt].end());
                sim.stepTick(cs, ev.data(), (int)ev.size());
                el.win.push_back(std::move(ev));
              }
              el.tailT = std::min((int)seedTicks.size() - 1, el.tailT + add);
            }
          }
        }

        // Generate B parallel mutations from elites!
        std::vector<TickVec> batch;
        std::vector<int> tails;
        batch.reserve(B); tails.reserve(B);
        for (int i = 0; i < B; ++i) {
          const auto& par = elites[i % elites.size()];
          TickVec w = par.win;
          int tailT = par.tailT;
          if (i < (int)elites.size()) {
            // Elitism: preserve unmodified
          } else if (par.out.exactFinishMs > 1e8f) {
            // Crash-walking mode: focus mutations in [crashTick - 220 .. crashTick - 6] + occasional seam tweak!
            int relC = std::clamp(par.out.crashTick - sStartT, 10, (int)w.size() - 2);
            int lo = (rng.ri(0, 4) == 0) ? 1 : std::max(1, relC - rng.ri(80, 260));
            int hi = std::min((int)w.size() - 2, relC - 2);
            int str = rng.ri(1, 5);
            mutateWindow(w, lo, hi, str, rng);
            if (rng.ri(0, 5) == 0) tailT = std::clamp(tailT + rng.ri(-4, 4), 1, (int)seedTicks.size() - 1);
          } else {
            // Clean-finish polishing mode: mutate anywhere in modWin to slash exactFinishMs!
            int span = rng.ri(40, std::max(45, (int)w.size() / 2));
            int lo = rng.ri(1, std::max(1, (int)w.size() - span - 1));
            int hi = std::min((int)w.size() - 2, lo + span);
            mutateWindow(w, lo, hi, rng.ri(1, 4), rng);
            if (rng.ri(0, 6) == 0) tailT = std::clamp(tailT + rng.ri(-2, 2), 1, (int)seedTicks.size() - 1);
          }
          batch.push_back(std::move(w));
          tails.push_back(tailT);
        }

        auto outs = gpu.evalBatch(seedTr.ckpts[sStartT], sStartT, L2, batch, tails, seedTicks, seedTr.accs);

        // Rank & select top 12 diverse elites
        std::vector<int> ord(B);
        for (int i = 0; i < B; ++i) ord[i] = i;
        std::sort(ord.begin(), ord.end(), [&](int a, int b) {
          bool aF = outs[a].exactFinishMs < 1e8f, bF = outs[b].exactFinishMs < 1e8f;
          if (aF != bF) return aF;
          if (aF) return outs[a].exactFinishMs < outs[b].exactFinishMs;
          // Prioritize furthest crashProgress, with slight bonus for faster time!
          float sA = outs[a].crashProgress - (float)outs[a].totalTicks * 0.015f;
          float sB = outs[b].crashProgress - (float)outs[b].totalTicks * 0.015f;
          return sA > sB;
        });

        int cleanCnt = 0;
        for (int i = 0; i < B; ++i) if (outs[i].exactFinishMs < 1e8f) cleanCnt++;
        if (outs[ord[0]].exactFinishMs < bestCleanMs) {
          bestCleanMs = outs[ord[0]].exactFinishMs;
          bestClean = { batch[ord[0]], tails[ord[0]], outs[ord[0]] };
        }

        std::vector<Elite> nextEl;
        for (int idx : ord) {
          if ((int)nextEl.size() >= 12) break;
          // Dedup near-identical fitness
          bool dup = false;
          for (const auto& e : nextEl) {
            if (std::fabs(e.out.crashProgress - outs[idx].crashProgress) < 0.05f &&
                std::fabs(e.out.exactFinishMs - outs[idx].exactFinishMs) < 0.002f &&
                e.out.crashTick == outs[idx].crashTick) { dup = true; break; }
          }
          if (!dup) nextEl.push_back({ batch[idx], tails[idx], outs[idx] });
        }
        elites.swap(nextEl);

        if (gen == 1 || gen % 5 == 0 || (cleanCnt > 0 && bestCleanMs < seedTr.exactFinishMs)) {
          double sec = std::chrono::duration<double>(std::chrono::steady_clock::now() - t0).count();
          const auto& top = elites[0];
          std::printf("  [Gen %3d | %5.1fs] clean=%4d/%d | topProg=%7.1fm (crashT=%6d) | bestExact=%9.3fms (%+7.3fms) | winLen=%zu\n",
            gen, sec, cleanCnt, B, top.out.crashProgress, top.out.crashTick,
            bestCleanMs < 1e8 ? bestCleanMs : 0.0,
            bestCleanMs < 1e8 ? (bestCleanMs - seedTr.exactFinishMs) : 0.0,
            top.win.size());
          std::fflush(stdout);
        }
      }

      if (bestCleanMs < 1e8) {
        TickVec full = assembleFull(sim, seedTr.ckpts[sStartT], seedTicks, seedTr.accs, sStartT, bestClean.win, bestClean.tailT);
        TraceInfo ver = traceFull(sim, initS, full, L2);
        std::printf("CPU VERIFY TRANSPLANT: fin=%d hc=%d L1=%d finishMs=%d exact=%.3fms (vs seed %.3fms -> %+.3fms)\n",
          (int)ver.finished, ver.hardCrashes, ver.lap1Ms, ver.finishMs, ver.exactFinishMs, seedTr.exactFinishMs, ver.exactFinishMs - seedTr.exactFinishMs);
        if (ver.finished && ver.hardCrashes == 0) {
          full.resize(ver.usedTicks);
          saveTicksJson(outPath.c_str(), full, ver.exactFinishMs, ver.finishMs);
          std::printf("SAVED: %s\n", outPath.c_str());
        }
      }
      return 0;
    }

    // =========================================================================
    // MODE 2: Full-Race Multi-Window 8ms GPU Macro-Evolution Sweep!
    // =========================================================================
    if (sweepSecs > 0.0) {
      TickVec best = seedTicks;
      TraceInfo bestTr = seedTr;
      auto t0 = std::chrono::steady_clock::now();
      auto elapsed = [&]() { return std::chrono::duration<double>(std::chrono::steady_clock::now() - t0).count(); };

      int totalWins = 0;
      uint64_t totalEvals = 0;
      int winLen = 360;
      int step = 200;

      for (int round = 1; elapsed() < sweepSecs; ++round) {
        std::printf("\n--- GPU Macro-Sweep Round %d (%.1fs, best=%.3fms, L1=%d) ---\n",
          round, elapsed(), bestTr.exactFinishMs, bestTr.lap1Ms);
        for (int wStart = (int)best.size() - winLen - 10; wStart >= 1 && elapsed() < sweepSecs; wStart -= step) {
          int wEnd = std::min((int)best.size() - 2, wStart + winLen);
          TickVec baseWin(best.begin() + wStart, best.begin() + wEnd);
          int tailT = wEnd;

          // Run 3 quick generations of B=1024 multi-edge macro mutations on this window!
          std::vector<TickVec> parents = { baseWin };
          std::vector<int> parTails = { tailT };
          for (int g = 0; g < 3 && elapsed() < sweepSecs; ++g) {
            std::vector<TickVec> batch; batch.reserve(B);
            std::vector<int> tails; tails.reserve(B);
            for (int i = 0; i < B; ++i) {
              TickVec w = parents[i % parents.size()];
              int tt = parTails[i % parTails.size()];
              if (i >= (int)parents.size()) {
                mutateWindow(w, 1, (int)w.size() - 2, rng.ri(1, 5), rng);
                if (rng.ri(0, 5) == 0) tt = std::clamp(tt + rng.ri(-3, 3), 1, (int)best.size() - 1);
              }
              batch.push_back(std::move(w));
              tails.push_back(tt);
            }
            auto outs = gpu.evalBatch(bestTr.ckpts[wStart], wStart, L2, batch, tails, best, bestTr.accs);
            totalEvals += B;
            int bi = -1;
            for (int i = 0; i < B; ++i) {
              if (outs[i].exactFinishMs < bestTr.exactFinishMs - 0.001f) {
                if (bi < 0 || outs[i].exactFinishMs < outs[bi].exactFinishMs) bi = i;
              }
            }
            if (bi >= 0) {
              TickVec candFull = assembleFull(sim, bestTr.ckpts[wStart], best, bestTr.accs, wStart, batch[bi], tails[bi]);
              TraceInfo ver = traceFull(sim, initS, candFull, L2);
              if (ver.finished && ver.hardCrashes == 0 && ver.exactFinishMs < bestTr.exactFinishMs - 0.001) {
                candFull.resize(ver.usedTicks);
                best.swap(candFull);
                bestTr = std::move(ver);
                totalWins++;
                std::printf("  [%.1fs] 🏆 WIN #%d @t=%d..%d: exact=%.3fms (fin=%d, L1=%d, Δseed=%+.3fms) | evals=%llu\n",
                  elapsed(), totalWins, wStart, wEnd, bestTr.exactFinishMs, bestTr.finishMs, bestTr.lap1Ms,
                  bestTr.exactFinishMs - seedTr.exactFinishMs, (unsigned long long)totalEvals);
                std::fflush(stdout);
                saveTicksJson(outPath.c_str(), best, bestTr.exactFinishMs, bestTr.finishMs);
                // Refresh parent
                wEnd = std::min((int)best.size() - 2, wStart + winLen);
                parents = { TickVec(best.begin() + wStart, best.begin() + wEnd) };
                parTails = { wEnd };
                break;
              }
            }
            // Keep top 4 fastest clean finishers as parents for next gen
            std::vector<int> clean;
            for (int i = 0; i < B; ++i) if (outs[i].exactFinishMs < 1e8f) clean.push_back(i);
            std::sort(clean.begin(), clean.end(), [&](int a, int b) { return outs[a].exactFinishMs < outs[b].exactFinishMs; });
            parents.clear(); parTails.clear();
            for (int i = 0; i < std::min<int>(4, (int)clean.size()); ++i) {
              parents.push_back(batch[clean[i]]);
              parTails.push_back(tails[clean[i]]);
            }
            if (parents.empty()) break;
          }
        }
      }
      std::printf("GPU Macro-Sweep DONE in %.1fs | %llu full-race GPU evals (%.0f/s) | %d wins | %.3fms -> %.3fms (%+.3fms)\n",
        elapsed(), (unsigned long long)totalEvals, totalEvals / elapsed(), totalWins,
        seedTr.exactFinishMs, bestTr.exactFinishMs, bestTr.exactFinishMs - seedTr.exactFinishMs);
    }
  }
  return 0;
}
