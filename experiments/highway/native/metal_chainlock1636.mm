/**
 * metal_chainlock1636.mm — Apple M1 Pro Metal GPU 12D Chained State-Lock Solver
 *
 * Bridges ANY faster prefix/sector discovery (e.g. official KartSim t=12 start-booster
 * extension `nowMs=7096 <= 7100ms`, or Turn 1 st=0 elimination) onto the WR00 basin
 * at Δ = -gain*8 ms (-8ms, -16ms, -24ms, ...) by chaining ~250-400 tick 12D state locks
 * (3D pos, 3D fwd, 3D vel, angVel.y, gauge, speedSlots, physicsState, stateRem, b44)
 * and testing 1,024 full-race closures on Metal GPU after every link.
 * --guard-b50 also checks whether the next reference short boost is still armed.
 * --guard-active-drift preserves an ongoing reference drift across a link boundary.
 * --guard-drift-reentry preserves a held drift key after the slide has ended.
 *
 * Build:
 *   clang++ -ObjC++ -std=c++20 -O3 -ffp-contract=off -I. \
 *     -framework Metal -framework Foundation \
 *     experiments/highway/native/metal_chainlock1636.mm \
 *     -o experiments/highway/native/metal_chainlock1636.bin
 */

#import <Foundation/Foundation.h>
#import <Metal/Metal.h>
#include "experiments/highway/native/loader.hpp"
#include <algorithm>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>

using namespace sim1636;
using TickVec = std::vector<std::vector<EdgeEvent>>;

struct TrackHeader {
  int32_t nTris, minCX, minCY, gridW, gridH, nRoute;
  float trackLength, pad;
};
struct AccSnapGPU {
  uint8_t leftHeld, rightHeld, rawDriftHeld;
  int8_t rawSteer;
  uint8_t forwardSource, p0, p1, p2;
};
struct EvoParams {
  int32_t nCands, tStart, maxTicks;
  float L2;
  int32_t refStopTick, p0, p1, p2;
};
struct EvoCandDesc {
  int32_t tickBase, nModTicks, evBase, tailStartT;
};
struct EvoOut {
  float exactFinishMs, crashProgress;
  int32_t finishMs, lap1Ms, crashTick, totalTicks;
  float endSpeedKmh;
  int32_t endSl;
  Vec3 endPos, endFwd, endVel;
  float endElapsedMs, endEx;
  int32_t endDr;
  float endGauge;
  int32_t endPhysState;
  float endB50, endAngVy, endB44;
  int32_t endStateRem;
};
struct Rng {
  uint64_t x = 0x123456789abcdef1ULL;
  inline uint64_t next() { x ^= x << 13; x ^= x >> 7; x ^= x << 17; return x; }
  inline int ri(int a, int b) { return a + (int)(next() % (uint64_t)(b - a + 1)); }
};

static void saveBin(const std::string& bp, const TickVec& ticks) {
  int32_t n = (int32_t)ticks.size(), tot = 0;
  std::vector<int32_t> off(n), cnt(n);
  std::vector<EdgeEvent> ev;
  for (int i = 0; i < n; ++i) {
    off[i] = tot;
    cnt[i] = (int32_t)ticks[i].size();
    tot += cnt[i];
    ev.insert(ev.end(), ticks[i].begin(), ticks[i].end());
  }
  FILE* bf = std::fopen(bp.c_str(), "wb");
  if (!bf) return;
  int32_t h[2] = { n, tot };
  std::fwrite(h, 4, 2, bf);
  std::fwrite(off.data(), 4, n, bf);
  std::fwrite(cnt.data(), 4, n, bf);
  std::fwrite(ev.data(), 2, tot, bf);
  std::fclose(bf);
}

static TickVec loadBin(const std::string& bp) {
  TickStream ts;
  ts.load(bp.c_str());
  TickVec out(ts.nTicks);
  for (int t = 0; t < ts.nTicks; ++t) {
    out[t].assign(ts.ev.data() + ts.off[t], ts.ev.data() + ts.off[t] + ts.cnt[t]);
  }
  return out;
}

static void saveJson(const std::string& p, const TickVec& ticks, double ex, int fMs) {
  saveBin(p + ".bin", ticks);
  FILE* fp = std::fopen(p.c_str(), "w");
  if (!fp) return;
  std::fprintf(fp,
    "{\"format\":\"kartweb-trajectory-v1\",\"vehicleId\":1636,\"trackId\":\"village_R01\","
    "\"laps\":2,\"speed\":7,\"dualBoostAuto\":false,\"startOffset\":0,\"tickMs\":8,"
    "\"totalTicks\":%zu,\"finishMs\":%d,\"exactFinishMs\":%.3f,\"ticks\":[",
    ticks.size(), fMs, ex);
  for (size_t t = 0; t < ticks.size(); ++t) {
    if (t) std::fputc(',', fp);
    std::fprintf(fp, "{\"tick\":%zu,\"timeMs\":%zu,\"edges\":[", t, t * 8);
    for (size_t j = 0; j < ticks[t].size(); ++j) {
      if (j) std::fputc(',', fp);
      std::fprintf(fp, "{\"action\":%u,\"down\":%s}", ticks[t][j].action, ticks[t][j].down ? "true" : "false");
    }
    std::fputs("]}", fp);
  }
  std::fputs("]}\n", fp);
  std::fclose(fp);
}

static std::vector<EdgeEvent> reconcileEdges(const KartState& s, const AccSnapGPU& tAcc) {
  std::vector<EdgeEvent> rec;
  if (s.rawDriftHeld && !tAcc.rawDriftHeld) rec.push_back({4, 0});
  else if (!s.rawDriftHeld && tAcc.rawDriftHeld) rec.push_back({4, 1});
  if (s.forwardSource > 0 && tAcc.forwardSource == 0) rec.push_back({2, 0});
  else if (s.forwardSource == 0 && tAcc.forwardSource > 0) rec.push_back({2, 1});
  if (s.leftHeld && !tAcc.leftHeld) rec.push_back({0, 0});
  if (s.rightHeld && !tAcc.rightHeld) rec.push_back({1, 0});
  if (tAcc.leftHeld && tAcc.rightHeld) {
    if (tAcc.rawSteer > 0) {
      if (!s.rightHeld) rec.push_back({1, 1});
      rec.push_back({0, 1});
    } else {
      if (!s.leftHeld) rec.push_back({0, 1});
      rec.push_back({1, 1});
    }
  } else {
    if (!s.leftHeld && tAcc.leftHeld) rec.push_back({0, 1});
    if (!s.rightHeld && tAcc.rightHeld) rec.push_back({1, 1});
  }
  return rec;
}

int main(int argc, char** argv) {
  @autoreleasepool {
    int gain = 1;
    int startLink = 0, endLink = 9999;
    int cutStart = -1, cutEnd = -1;
    int slOffsetUntil = -1, skipDoubleT = -1, remFreeUntil = -1;
    int shiftEdgeFrom = -1, shiftEdgeTo = -1;
    int B = 4096, gensOverride = 0, linkStep = 270;
    bool allowWLink1 = false, exGe = false, guardB50 = false, guardActiveDrift = false, guardReentry = false;
    std::string ckptPath = "/tmp/chainlock_ckpt.bin";
    std::string resumeBin = "";
    std::string outPath = "experiments/highway/native/out_chainlock_wr.trajectory.json";
    std::string seedPath = "experiments/highway/native/wr00_ticks.bin";
    double recordThreshold = 90983.525;

    for (int i = 1; i < argc; ++i) {
      std::string a = argv[i];
      if (a == "--gain" && i + 1 < argc) gain = std::atoi(argv[++i]);
      else if (a == "--start-link" && i + 1 < argc) startLink = std::atoi(argv[++i]);
      else if (a == "--end-link" && i + 1 < argc) endLink = std::atoi(argv[++i]);
      else if (a == "--B" && i + 1 < argc) B = std::atoi(argv[++i]);
      else if (a == "--gens" && i + 1 < argc) gensOverride = std::atoi(argv[++i]);
      else if (a == "--step" && i + 1 < argc) linkStep = std::atoi(argv[++i]);
      else if (a == "--resume" && i + 1 < argc) resumeBin = argv[++i];
      else if (a == "--ckpt" && i + 1 < argc) ckptPath = argv[++i];
      else if (a == "--out" && i + 1 < argc) outPath = argv[++i];
      else if (a == "--seed" && i + 1 < argc) seedPath = argv[++i];
      else if (a == "--threshold" && i + 1 < argc) recordThreshold = std::atof(argv[++i]);
      else if (a == "--allow-w-link1") allowWLink1 = true;
      else if (a == "--cut-at" && i + 2 < argc) { cutStart = std::atoi(argv[++i]); cutEnd = std::atoi(argv[++i]); }
      else if (a == "--sl-offset-until" && i + 1 < argc) slOffsetUntil = std::atoi(argv[++i]);
      else if (a == "--skip-double" && i + 1 < argc) skipDoubleT = std::atoi(argv[++i]);
      else if (a == "--rem-free-until" && i + 1 < argc) remFreeUntil = std::atoi(argv[++i]);
      else if (a == "--ex-ge") exGe = true;
      else if (a == "--guard-b50") guardB50 = true;
      else if (a == "--guard-active-drift") guardActiveDrift = true;
      else if (a == "--guard-drift-reentry") guardReentry = true;
      else if (a == "--shift-edge" && i + 2 < argc) { shiftEdgeFrom = std::atoi(argv[++i]); shiftEdgeTo = std::atoi(argv[++i]); }
    }

    Sim1636 sim;
    KartState initS{};
    std::vector<RefCheck> ch;
    sim.track.loadGeoBin("experiments/highway/native/village_R01_geo.bin");
    loadSceneMeta("experiments/highway/native/scene_meta.bin", sim, initS, ch);
    const float L2 = sim.track.trackLength * 2.f;

    TickVec seed = loadBin(seedPath);
    if (seed.size() < 431 || B < 16 || gain < 0 || linkStep <= 40 ||
        (cutStart >= 0 && (cutEnd <= cutStart + gain + 20 || cutEnd >= (int)seed.size()))) {
      std::fprintf(stderr, "Invalid seed, batch size, or link range\n");
      return 1;
    }
    std::vector<AccSnapGPU> seedAccs(seed.size());
    std::vector<KartState> seedCk(seed.size());
    {
      KartState s = initS;
      for (size_t t = 0; t < seed.size(); ++t) {
        seedCk[t] = s;
        seedAccs[t] = { (uint8_t)s.leftHeld, (uint8_t)s.rightHeld, (uint8_t)s.rawDriftHeld,
                        s.rawSteer, s.forwardSource, 0, 0, 0 };
        sim.stepTick(s, seed[t].data(), (int)seed[t].size());
      }
    }

    id<MTLDevice> dev = MTLCreateSystemDefaultDevice();
    NSError* err = nil;
    id<MTLLibrary> lib = [dev newLibraryWithURL:[NSURL fileURLWithPath:@"experiments/highway/native/sim1636.metallib"] error:&err];
    id<MTLComputePipelineState> pso = [dev newComputePipelineStateWithFunction:[lib newFunctionWithName:@"eval_window_batch"] error:&err];
    id<MTLCommandQueue> q = [dev newCommandQueue];
    auto mk = [&](const void* p, size_t n) {
      return [dev newBufferWithBytes:p length:std::max<size_t>(n, 16) options:MTLResourceStorageModeShared];
    };
    TrackHeader th{ (int32_t)sim.track.tris.size(), sim.track.minCX, sim.track.minCY,
                    sim.track.gridW, sim.track.gridH, (int32_t)sim.track.route.size(),
                    sim.track.trackLength, 0.f };
    id<MTLBuffer> bTh = mk(&th, sizeof(th));
    id<MTLBuffer> bTun = mk(&sim.tun, sizeof(sim.tun));
    id<MTLBuffer> bTris = mk(sim.track.tris.data(), sim.track.tris.size() * sizeof(Triangle));
    id<MTLBuffer> bCO = mk(sim.track.cellOffsets.data(), sim.track.cellOffsets.size() * 4);
    id<MTLBuffer> bCC = mk(sim.track.cellCounts.data(), sim.track.cellCounts.size() * 4);
    id<MTLBuffer> bFT = mk(sim.track.flatTris.data(), sim.track.flatTris.size() * 4);
    id<MTLBuffer> bRt = mk(sim.track.route.data(), sim.track.route.size() * sizeof(RoutePt));
    TickVec tailSeed = seed;
    if (skipDoubleT > 0 && skipDoubleT + 1 < (int)tailSeed.size()) {
      std::vector<EdgeEvent> k0, k1;
      for (auto e : tailSeed[skipDoubleT]) if (e.action != 2 && e.action != 5) k0.push_back(e);
      for (auto e : tailSeed[skipDoubleT + 1]) if (e.action != 5) k1.push_back(e);
      tailSeed[skipDoubleT] = std::move(k0);
      tailSeed[skipDoubleT + 1] = std::move(k1);
    }
    if (shiftEdgeFrom > 0 && shiftEdgeTo > 0 && shiftEdgeFrom + 1 < (int)tailSeed.size() && shiftEdgeTo + 1 < (int)tailSeed.size()) {
      std::vector<EdgeEvent> moved0, moved1, keep0, keep1;
      for (auto e : tailSeed[shiftEdgeFrom]) {
        if (e.action == 2 || e.action == 5) moved0.push_back(e); else keep0.push_back(e);
      }
      for (auto e : tailSeed[shiftEdgeFrom + 1]) {
        if (e.action == 5) moved1.push_back(e); else keep1.push_back(e);
      }
      tailSeed[shiftEdgeFrom] = std::move(keep0);
      tailSeed[shiftEdgeFrom + 1] = std::move(keep1);
      tailSeed[shiftEdgeTo].insert(tailSeed[shiftEdgeTo].end(), moved0.begin(), moved0.end());
      tailSeed[shiftEdgeTo + 1].insert(tailSeed[shiftEdgeTo + 1].end(), moved1.begin(), moved1.end());
      printf("Applied tailSeed --shift-edge %d -> %d (%zu + %zu edges)\n", shiftEdgeFrom, shiftEdgeTo, moved0.size(), moved1.size());
    }
    int32_t sN = (int32_t)tailSeed.size();
    std::vector<int32_t> sOff(sN), sCnt(sN);
    std::vector<EdgeEvent> sEv;
    int32_t totS = 0;
    for (int i = 0; i < sN; ++i) {
      sOff[i] = totS;
      sCnt[i] = (int32_t)tailSeed[i].size();
      totS += sCnt[i];
      sEv.insert(sEv.end(), tailSeed[i].begin(), tailSeed[i].end());
    }
    id<MTLBuffer> bSOff = mk(sOff.data(), sN * 4);
    id<MTLBuffer> bSCnt = mk(sCnt.data(), sN * 4);
    id<MTLBuffer> bSEv = mk(sEv.data(), sEv.size() * 2);
    id<MTLBuffer> bSAcc = mk(seedAccs.data(), sN * sizeof(AccSnapGPU));
    id<MTLBuffer> bSN = mk(&sN, 4);

    auto runGPU = [&](const KartState& startS, int tStart, const std::vector<TickVec>& batch,
                      const std::vector<int>& tails, int maxTicks) {
      int B = (int)batch.size();
      std::vector<EvoOut> res(B);
      @autoreleasepool {
        std::vector<EvoCandDesc> descs(B);
        std::vector<int32_t> cOff, cCnt;
        std::vector<EdgeEvent> cEv;
        for (int i = 0; i < B; ++i) {
          int mL = (int)batch[i].size();
          descs[i] = { (int32_t)cOff.size(), mL, (int32_t)cEv.size(), tails[i] };
          int32_t lo = 0;
          for (int t = 0; t < mL; ++t) {
            cOff.push_back(lo);
            cCnt.push_back((int32_t)batch[i][t].size());
            lo += (int32_t)batch[i][t].size();
            cEv.insert(cEv.end(), batch[i][t].begin(), batch[i][t].end());
          }
        }
        id<MTLBuffer> bStart = mk(&startS, sizeof(KartState));
        id<MTLBuffer> bD = mk(descs.data(), B * sizeof(EvoCandDesc));
        id<MTLBuffer> bCO2 = mk(cOff.data(), cOff.size() * 4);
        id<MTLBuffer> bCC2 = mk(cCnt.data(), cCnt.size() * 4);
        id<MTLBuffer> bCE = mk(cEv.data(), cEv.size() * 2);
        EvoParams ep{ B, tStart, maxTicks, L2, 0, 0, 0, 0 };
        id<MTLBuffer> bEP = mk(&ep, sizeof(ep));
        id<MTLBuffer> bOut = [dev newBufferWithLength:B * sizeof(EvoOut) options:MTLResourceStorageModeShared];
        id<MTLCommandBuffer> cb = [q commandBuffer];
        id<MTLComputeCommandEncoder> enc = [cb computeCommandEncoder];
        [enc setComputePipelineState:pso];
        [enc setBuffer:bTh offset:0 atIndex:0];
        [enc setBuffer:bTun offset:0 atIndex:1];
        [enc setBuffer:bTris offset:0 atIndex:2];
        [enc setBuffer:bCO offset:0 atIndex:3];
        [enc setBuffer:bCC offset:0 atIndex:4];
        [enc setBuffer:bFT offset:0 atIndex:5];
        [enc setBuffer:bRt offset:0 atIndex:6];
        [enc setBuffer:bStart offset:0 atIndex:7];
        [enc setBuffer:bD offset:0 atIndex:8];
        [enc setBuffer:bCO2 offset:0 atIndex:9];
        [enc setBuffer:bCC2 offset:0 atIndex:10];
        [enc setBuffer:bCE offset:0 atIndex:11];
        [enc setBuffer:bSOff offset:0 atIndex:12];
        [enc setBuffer:bSCnt offset:0 atIndex:13];
        [enc setBuffer:bSEv offset:0 atIndex:14];
        [enc setBuffer:bSAcc offset:0 atIndex:15];
        [enc setBuffer:bSN offset:0 atIndex:16];
        [enc setBuffer:bEP offset:0 atIndex:17];
        [enc setBuffer:bOut offset:0 atIndex:18];
        [enc dispatchThreads:MTLSizeMake(B, 1, 1) threadsPerThreadgroup:MTLSizeMake(64, 1, 1)];
        [enc endEncoding];
        [cb commit];
        [cb waitUntilCompleted];
        std::memcpy(res.data(), bOut.contents, B * sizeof(EvoOut));
      }
      return res;
    };

    TickVec cur;
    if (!resumeBin.empty()) {
      cur = loadBin(resumeBin);
      printf("Resumed from %s (%zu ticks), startLink=%d, gain=%d (-%dms)\n",
             resumeBin.c_str(), cur.size(), startLink, gain, gain * 8);
    } else if (cutStart >= 0 && cutEnd > cutStart + gain + 20) {
      int mid = (cutStart + cutEnd) / 2;
      cur.assign(seed.begin(), seed.begin() + mid);
      for (int t = mid + gain; t < cutEnd; ++t) {
        std::vector<EdgeEvent> ev = seed[t];
        if (t == mid + gain) {
          for (int k = mid; k < mid + gain; ++k)
            for (auto e : seed[k]) ev.push_back(e);
        }
        cur.push_back(std::move(ev));
      }
      KartState s = initS;
      for (const auto& tk : cur) sim.stepTick(s, tk.data(), (int)tk.size());
      auto rec = reconcileEdges(s, seedAccs[cutEnd]);
      for (int k = cutEnd; k < (int)seed.size(); ++k) {
        std::vector<EdgeEvent> ev;
        if (k == cutEnd) ev = rec;
        ev.insert(ev.end(), seed[k].begin(), seed[k].end());
        cur.push_back(std::move(ev));
      }
      printf("[SECTOR CUT MODE] Shaving -%d ticks inside [%d..%d] (cut@%d), chaining to finish!\n", gain, cutStart, cutEnd, mid);
    } else {
      cur.assign(seed.begin(), seed.begin() + 13);
      cur[12].push_back({2, 0});
      cur[12].push_back({2, 1});
      for (int t = 13; t < 430 - gain; ++t) cur.push_back(seed[t]);
      std::vector<EdgeEvent> keep;
      for (auto e : cur[186]) if (e.action != 2) keep.push_back(e);
      cur[186] = keep;
      cur[187].push_back({2, 0});
      cur[187].push_back({2, 1});
      keep.clear();
      for (auto e : cur[394]) if (e.action != 2) keep.push_back(e);
      cur[394] = keep;
      int nf = 394 - gain;
      cur[nf].push_back({5, 0});
      cur[nf].push_back({2, 0});
      cur[nf].push_back({2, 1});
      cur[nf].push_back({5, 1});
      KartState s = initS;
      for (const auto& tk : cur) sim.stepTick(s, tk.data(), (int)tk.size());
      auto rec = reconcileEdges(s, seedAccs[430]);
      for (int k = 430; k < (int)seed.size(); ++k) {
        std::vector<EdgeEvent> ev;
        if (k == 430) ev = rec;
        ev.insert(ev.end(), seed[k].begin(), seed[k].end());
        cur.push_back(std::move(ev));
      }
      printf("Initialized tap@12 chainlock: gain=%d (-%dms), allowWLink1=%d\n", gain, gain * 8, (int)allowWLink1);
    }

    struct Link { int tStart; int targetT; int gens; bool allowShift5; };
    std::vector<Link> links;
    {
      int firstT0 = (cutStart >= 0) ? cutStart : 13;
      int firstT1 = (cutStart >= 0) ? cutEnd : 430;
      links.push_back({ firstT0, firstT1, (cutStart >= 0 ? 180 : 140), cutStart >= 0 });
      int prevTarget = firstT1;
      while (prevTarget < (int)seed.size() - 200) {
        int want = prevTarget + linkStep;
        if (want >= (int)seed.size() - 150) want = (int)seed.size() - 150;
        int bestT = want, bestPen = 1000000000;
        int loT = std::max(prevTarget + std::min(160, linkStep - 40), want - 55);
        int hiT = std::min((int)seed.size() - 120, want + 55);
        for (int t = loT; t <= hiT; ++t) {
          const auto& cs = seedCk[t];
          int pen = std::abs(t - want);
          if (!cs.grounded) pen += 5000;
          if (cs.activeDrift) pen += 2500;
          if (cs.drifting) pen += 400;
          if (cs.driftLifecycleB50 > 0.f) pen += 300;
          if (cs.instantAccelerationActive) pen += 800;
          if (pen < bestPen) { bestPen = pen; bestT = t; }
        }
        int wSt = std::max(prevTarget - 110, firstT0);
        links.push_back({ wSt, bestT, (bestT > 4500 ? 170 : 150), bestT >= 800 });
        prevTarget = bestT;
      }
      printf("Auto-generated %zu clean grounded links (avoiding activeDrift=1 / airborne / EX-active)!\n", links.size());
    }

    Rng rng{ 0x123456789abcdef1ULL ^ (uint64_t)startLink };
    for (size_t li = (size_t)startLink; li < links.size() && (int)li < endLink; ++li) {
      auto lk = links[li];
      if (gensOverride > 0) lk.gens = gensOverride;
      int wStart = lk.tStart;
      int wEnd = lk.targetT - gain;
      int wLen = wEnd - wStart;
      if (wStart < 0 || wLen < 5 || wEnd > (int)cur.size()) {
        std::fprintf(stderr, "Missing or truncated input for link %zu\n", li + 1);
        return 1;
      }
      const KartState& tgt = seedCk[lk.targetT];
      // Re-pressing drift during decay can restore the key but leave activeDrift false.
      // Keep the initiating row intact, then suppress releases only in the held interval.
      const bool holdDrift = guardActiveDrift && tgt.activeDrift && tgt.rawDriftHeld;
      int heldFrom = wLen;
      if (holdDrift) {
        while (heldFrom > 0) {
          const auto& prev = seedCk[wStart + gain + heldFrom - 1];
          if (!prev.activeDrift || !prev.rawDriftHeld) break;
          --heldFrom;
        }
      }
      // B44 is the running boost. B50 is the short time left to start the next one.
      // Only guard a window that the reference actually spends before it expires.
      int tapDelay = -1;
      if (guardB50 && tgt.driftLifecycleB50 > 0.f) {
        for (int t = lk.targetT; t + 1 < (int)seedCk.size(); ++t) {
          const auto& before = seedCk[t];
          const auto& after = seedCk[t + 1];
          if (before.driftLifecycleB50 <= 0.f) break;
          if (after.physicsState == 2 && after.driftLifecycleB44 > before.driftLifecycleB44) {
            tapDelay = t - lk.targetT;
            break;
          }
          if (after.driftLifecycleB50 > before.driftLifecycleB50) break;
        }
        if (tapDelay >= 0) printf("Guarding next short boost in %d ticks\n", tapDelay);
      }
      int tgtSl = (tgt.speedSlots[0] == 6) + (tgt.speedSlots[1] == 6);
      if (slOffsetUntil > 0 && lk.targetT <= slOffsetUntil && tgtSl > 0) tgtSl -= 1;
      bool relaxRem = (remFreeUntil > 0 && lk.targetT <= remFreeUntil);

      KartState sStart = initS;
      for (int t = 0; t < wStart; ++t) sim.stepTick(sStart, cur[t].data(), (int)cur[t].size());
      if (sStart.hardCrashes || sStart.finished) {
        std::fprintf(stderr, "Invalid prefix for link %zu\n", li + 1);
        return 1;
      }
      printf("\n=== LINK %2zu: [%5d..%5d] -> WR00[%5d] (p=%6.1fm dr=%d st=%2d rem=%4d sl=%d g=%4.0f) ===\n",
             li + 1, wStart, wEnd, lk.targetT, tgt.progress, (int)tgt.drifting, tgt.physicsState,
             tgt.stateRemainingMs, tgtSl, tgt.committedGauge);

      TickVec baseW(cur.begin() + wStart, cur.begin() + wEnd);
      std::vector<TickVec> elites = { baseW };
      std::vector<int> noTail(B, -1);
      bool allowW = (li == 0 && allowWLink1);
      int lockNitroAbs = (cutStart >= 0) ? -99999 : (394 - gain);

      for (int gen = 1; gen <= lk.gens; ++gen) {
        std::vector<TickVec> batch;
        batch.reserve(B);
        if (gen == 1) {
          // Deterministically seed all ±1..±6 tick shifts of every 2:0+2:1 short-boost and 8:1+8:0 EX edge!
          batch.push_back(baseW);
          for (int t = 1; t < wLen - 1 && (int)batch.size() < B / 4; ++t) {
            for (uint8_t act : { (uint8_t)2, (uint8_t)8 }) {
              int ja = -1, jb = -1;
              for (int q = 0; q < (int)baseW[t].size(); ++q) {
                if (baseW[t][q].action == act && baseW[t][q].down == 0) ja = q;
                if (baseW[t][q].action == act && baseW[t][q].down == 1) jb = q;
              }
              if (ja >= 0 && jb >= 0) {
                for (int sh = -6; sh <= 6 && (int)batch.size() < B / 4; ++sh) {
                  if (sh == 0) continue;
                  int nt = std::clamp(t + sh, 1, wLen - 2);
                  if (nt == t || wStart + nt == lockNitroAbs) continue;
                  TickVec w = baseW;
                  auto e1 = w[t][std::min(ja, jb)], e2 = w[t][std::max(ja, jb)];
                  w[t].erase(w[t].begin() + std::max(ja, jb));
                  w[t].erase(w[t].begin() + std::min(ja, jb));
                  w[nt].push_back(e1); w[nt].push_back(e2);
                  batch.push_back(std::move(w));
                }
              } else if (act == 8 && jb >= 0) {
                // Single 8:1 (EX down) with 8:0 on a later tick
                for (int sh = -6; sh <= 6 && (int)batch.size() < B / 4; ++sh) {
                  if (sh == 0) continue;
                  int nt = std::clamp(t + sh, 1, wLen - 2);
                  if (nt == t) continue;
                  TickVec w = baseW;
                  auto e1 = w[t][jb];
                  w[t].erase(w[t].begin() + jb);
                  w[nt].push_back(e1);
                  batch.push_back(std::move(w));
                }
              }
            }
          }
        }
        for (int i = (int)batch.size(); i < B; ++i) {
          TickVec w = elites[i % elites.size()];
          if (i >= (int)elites.size() || gen == 1) {
            int nM = rng.ri(1, gen < lk.gens / 3 ? 4 : (gen < 2 * lk.gens / 3 ? 2 : 1));
            int mS = gen < lk.gens / 3 ? 4 : (gen < 2 * lk.gens / 3 ? 2 : 1);
            for (int m = 0; m < nM; ++m) {
              int t = rng.ri(2, wLen - 3);
              if (wStart + t == lockNitroAbs) continue;
              if (!w[t].empty() && rng.ri(0, 2) > 0) {
                int j = rng.ri(0, (int)w[t].size() - 1);
                auto ev = w[t][j];
                if (ev.action == 2 || ev.action == 8) {
                  // Move paired 2:0+2:1 (short boost) or 8:1+8:0 (EX pulse) atomically!
                  int jPair = -1;
                  for (int q = 0; q < (int)w[t].size(); ++q) {
                    if (q != j && w[t][q].action == ev.action && w[t][q].down != ev.down) { jPair = q; break; }
                  }
                  if (jPair < 0 && !allowW) continue;
                  int nt = std::clamp(t + rng.ri(-mS, mS), 1, wLen - 2);
                  if (nt != t && wStart + nt != lockNitroAbs) {
                    if (jPair >= 0) {
                      auto e1 = w[t][std::min(j, jPair)], e2 = w[t][std::max(j, jPair)];
                      w[t].erase(w[t].begin() + std::max(j, jPair));
                      w[t].erase(w[t].begin() + std::min(j, jPair));
                      w[nt].push_back(e1); w[nt].push_back(e2);
                    } else {
                      w[t].erase(w[t].begin() + j);
                      w[nt].push_back(ev);
                    }
                  }
                  continue;
                }
                if (ev.action == 5 && !lk.allowShift5) continue;
                int nt = std::clamp(t + rng.ri(-mS, mS), 1, wLen - 2);
                if (nt != t && wStart + nt != lockNitroAbs) {
                  w[t].erase(w[t].begin() + j);
                  w[nt].push_back(ev);
                }
              } else {
                int r = rng.ri(0, allowW ? 8 : 7);
                if (r == 8 && allowW && wStart + t >= 190 && wStart + t <= 385) {
                  w[t].push_back({2, 0});
                  w[t].push_back({2, 1});
                } else {
                  uint8_t act = (r < 3) ? 0 : (r < 6 ? 1 : 4);
                  int dur = rng.ri(1, gen < lk.gens / 2 ? 3 : 1);
                  w[t].push_back({act, 1});
                  w[std::min(wLen - 2, t + dur)].push_back({act, 0});
                }
              }
            }
          }
          batch.push_back(std::move(w));
        }
        if (holdDrift) {
          for (auto& w : batch)
            for (int t = heldFrom; t < wLen; ++t)
              std::erase_if(w[t], [](const EdgeEvent& e) { return e.action == 4 && !e.down; });
        }
        auto out = runGPU(sStart, wStart, batch, noTail, wLen);
        std::vector<float> sc(B);
        for (int i = 0; i < B; ++i) {
          const auto& o = out[i];
          if (o.crashTick < 999000) { sc[i] = 1e6f - o.crashProgress; continue; }
          float dx = o.endPos.x - tgt.pos.x, dyP = o.endPos.y - tgt.pos.y, dz = o.endPos.z - tgt.pos.z;
          float dp = std::sqrt(dx * dx + dyP * dyP + dz * dz);
          float fdot = o.endFwd.x * tgt.forward.x + o.endFwd.y * tgt.forward.y + o.endFwd.z * tgt.forward.z;
          float dy = std::acos(std::clamp(fdot, -1.f, 1.f)) * 57.2958f;
          float dvx = o.endVel.x - tgt.vel.x, dvy = o.endVel.y - tgt.vel.y, dvz = o.endVel.z - tgt.vel.z;
          float dv = std::sqrt(dvx * dvx + dvy * dvy + dvz * dvz) * 3.6f;
          float daw = std::fabs(o.endAngVy - tgt.angVel.y);
          float dg = std::fabs(o.endGauge - tgt.committedGauge) / 50.f;
          float dsl = (float)std::abs(o.endSl - tgtSl) * 150.f;
          float dst = (o.endPhysState != tgt.physicsState) ? 150.f : 0.f;
          float ddr = (o.endDr != (int)tgt.drifting) ? 40.f : 0.f;
          float drem = relaxRem ? 0.f : std::fabs((float)(o.endStateRem - tgt.stateRemainingMs)) * 25.f;
          float db44 = std::fabs(o.endB44 - tgt.driftLifecycleB44) * 30.f;
          float dex = exGe ? std::max(0.f, tgt.instantGauge - o.endEx) * 1.5f
                           : std::fabs(o.endEx - tgt.instantGauge) * 1.5f;
          sc[i] = dp * 150.f + dy * 60.f + dv * 30.f + daw * 220.f + dg + dsl + dst + ddr + drem + db44 + dex;
          if (tapDelay >= 0 && o.endB50 <= tapDelay * 0.008f) sc[i] += 1800.f;
        }
        std::vector<int> ord(B);
        for (int i = 0; i < B; ++i) ord[i] = i;
        std::sort(ord.begin(), ord.end(), [&](int a, int b) { return sc[a] < sc[b]; });
        elites.clear();
        for (int i = 0; i < 16; ++i) elites.push_back(batch[ord[i]]);
        if (gen == 1 || gen == lk.gens || sc[ord[0]] < 3.5f) {
          const auto& o = out[ord[0]];
          float dx = o.endPos.x - tgt.pos.x, dyP = o.endPos.y - tgt.pos.y, dz = o.endPos.z - tgt.pos.z;
          float dp = std::sqrt(dx * dx + dyP * dyP + dz * dz);
          float along = dx * tgt.forward.x + dyP * tgt.forward.y + dz * tgt.forward.z;
          float lat = dx * tgt.right.x + dyP * tgt.right.y + dz * tgt.right.z;
          float fdot = o.endFwd.x * tgt.forward.x + o.endFwd.y * tgt.forward.y + o.endFwd.z * tgt.forward.z;
          float dy = std::acos(std::clamp(fdot, -1.f, 1.f)) * 57.2958f;
          float dvx = o.endVel.x - tgt.vel.x, dvy = o.endVel.y - tgt.vel.y, dvz = o.endVel.z - tgt.vel.z;
          float dv = std::sqrt(dvx * dvx + dvy * dvy + dvz * dvz) * 3.6f;
          printf("  [Gen %3d] sc=%7.2f | dPos=%.4fm (al=%+.3f lt=%+.3f) dYaw=%.3fdeg dVel=%.3fkm/h dAw=%.4f dG=%.0f sl=%d(%d) st=%d(%d) rem=%d(%d) ex=%.0f(%.0f)\n",
                 gen, sc[ord[0]], dp, along, lat, dy, dv, std::fabs(o.endAngVy - tgt.angVel.y),
                 std::fabs(o.endGauge - tgt.committedGauge), o.endSl, tgtSl, o.endPhysState,
                 tgt.physicsState, o.endStateRem, tgt.stateRemainingMs, o.endEx, tgt.instantGauge);
          fflush(stdout);
          if (sc[ord[0]] < 3.5f) break;
        }
      }
      if (holdDrift) {
        // The GPU reports drifting, which also includes passive sliding. Replay from
        // the real prefix to check the active latch before committing the next link.
        auto held = std::find_if(elites.begin(), elites.end(), [&](const TickVec& w) {
          KartState s = sStart;
          for (const auto& tk : w) sim.stepTick(s, tk.data(), (int)tk.size());
          return !s.hardCrashes && s.activeDrift && s.rawDriftHeld;
        });
        if (held == elites.end()) {
          printf("  [STOP] Link %zu has no elite holding the reference drift\n", li + 1);
          break;
        }
        printf("  [Drift] held from row %d, selected elite %zu\n", wStart + heldFrom, (size_t)(held - elites.begin()));
        std::iter_swap(elites.begin(), held);
      }
      // Reconciliation can press drift while steering. Once the original
      // trigger has ended, compare the hold latch too, even while driving straight.
      if (guardReentry && tgt.rawDriftHeld && tgt.driftStartedThisHold &&
          !tgt.drifting && !tgt.triggerPhase && !holdDrift) {
        int begin = wLen;
        while (begin > 0 && wStart + gain + begin > 0) {
          const auto& p = seedCk[wStart + gain + begin - 1];
          if (!p.rawDriftHeld || !p.driftStartedThisHold || p.drifting || p.triggerPhase) break;
          --begin;
        }
        // Try the original events first. Only the interval already held in the reference
        // may lose release events, and every change must pass a fresh physical replay.
        bool matched = false;
        for (int k = 0; k < int(elites.size()) && !matched; ++k) {
          auto w = elites[k];
          for (int pass = 0; pass < 2; ++pass) {
            if (pass) {
              int removed = 0;
              for (int i = begin; i < wLen; ++i)
                removed += std::erase_if(w[i], [](const EdgeEvent& e) { return e.action == 4 && !e.down; });
              if (!removed) break;
            }
            KartState s = sStart;
            for (const auto& tk : w) sim.stepTick(s, tk.data(), (int)tk.size());
            if (s.hardCrashes || s.drifting || s.triggerPhase || !s.rawDriftHeld ||
                !s.driftStartedThisHold || s.delayedDriftRequest) continue;
            if (pass && (std::hypot(s.pos.x - tgt.pos.x, s.pos.z - tgt.pos.z) > .25f ||
                         std::hypot(s.vel.x - tgt.vel.x, s.vel.z - tgt.vel.z) > .2f ||
                         s.physicsState != tgt.physicsState || sim.nitroCount(s) != tgtSl)) continue;
            printf("  [Reentry] matched held drift at %d with elite %d, suppress releases=%d from %d\n",
                   lk.targetT, k, pass, wStart + begin);
            elites[0] = std::move(w);
            matched = true;
            break;
          }
        }
        if (!matched) {
          printf("  [STOP] Link %zu has no elite maintaining the drift key without a new trigger\n", li + 1);
          break;
        }
      }
      {
        // Quick abort if locked error > 1.2m
        KartState sChk = sStart;
        for (const auto& tk : elites[0]) sim.stepTick(sChk, tk.data(), (int)tk.size());
        float errM = std::sqrt((sChk.pos.x-tgt.pos.x)*(sChk.pos.x-tgt.pos.x)+(sChk.pos.y-tgt.pos.y)*(sChk.pos.y-tgt.pos.y)+(sChk.pos.z-tgt.pos.z)*(sChk.pos.z-tgt.pos.z));
        if (errM > 1.2f) {
          printf("  [STOP] Link %zu lock error %.3fm > 1.2m — stopping early!\n", li + 1, errM);
          break;
        }
      }

      TickVec nextCur(cur.begin(), cur.begin() + wStart);
      nextCur.insert(nextCur.end(), elites[0].begin(), elites[0].end());
      {
        KartState sx = sStart;
        for (const auto& tk : elites[0]) sim.stepTick(sx, tk.data(), (int)tk.size());
        auto rec = reconcileEdges(sx, seedAccs[lk.targetT]);
        for (int k = lk.targetT; k < (int)tailSeed.size(); ++k) {
          std::vector<EdgeEvent> ev;
          if (k == lk.targetT) ev = rec;
          ev.insert(ev.end(), tailSeed[k].begin(), tailSeed[k].end());
          nextCur.push_back(std::move(ev));
        }
      }
      cur = std::move(nextCur);
      saveBin(ckptPath, cur);

      std::vector<TickVec> fBatch;
      fBatch.reserve(1024);
      std::vector<int> fTails(1024, lk.targetT);
      for (int i = 0; i < 1024; ++i) {
        TickVec w = elites[i % elites.size()];
        if (i >= (int)elites.size()) {
          int t = rng.ri(std::max(2, wLen - 100), wLen - 3);
          if (!w[t].empty() && rng.ri(0, 1)) {
            int j = rng.ri(0, (int)w[t].size() - 1);
            auto ev = w[t][j];
            if (ev.action != 2 && ev.action != 5 && ev.action != 8) {
              int nt = std::clamp(t + rng.ri(-1, 1), 1, wLen - 2);
              if (nt != t) { w[t].erase(w[t].begin() + j); w[nt].push_back(ev); }
            }
          } else {
            uint8_t act = (uint8_t)rng.ri(0, 1);
            w[t].push_back({act, 1});
            w[std::min(wLen - 2, t + 1)].push_back({act, 0});
          }
        }
        fBatch.push_back(std::move(w));
      }
      auto fOut = runGPU(sStart, wStart, fBatch, fTails, 12000);
      int nClean = 0, bi = -1;
      float bestP = 0.f;
      for (int i = 0; i < 1024; ++i) {
        if (fOut[i].crashProgress > bestP) bestP = fOut[i].crashProgress;
        if (fOut[i].exactFinishMs < 1e8f) {
          nClean++;
          if (bi < 0 || fOut[i].exactFinishMs < fOut[bi].exactFinishMs) bi = i;
        }
      }
      printf("  [Full-Race Closure Check] clean=%d/1024 | maxProg=%.1fm | bestExact=%.3fms\n",
             nClean, bestP, bi >= 0 ? fOut[bi].exactFinishMs : 0.0);
      fflush(stdout);
      if (bi >= 0 && fOut[bi].exactFinishMs < (float)recordThreshold) {
        TickVec win(cur.begin(), cur.begin() + wStart);
        win.insert(win.end(), fBatch[bi].begin(), fBatch[bi].end());
        KartState sx = initS;
        for (const auto& tk : win) sim.stepTick(sx, tk.data(), (int)tk.size());
        auto rec = reconcileEdges(sx, seedAccs[lk.targetT]);
        float pp = sx.progress;
        for (int k = lk.targetT; k < (int)seed.size() + 60; ++k) {
          std::vector<EdgeEvent> ev;
          if (k == lk.targetT) ev = rec;
          if (k < (int)seed.size()) ev.insert(ev.end(), seed[k].begin(), seed[k].end());
          pp = sx.progress;
          sim.stepTick(sx, ev.data(), (int)ev.size());
          win.push_back(std::move(ev));
          if (sx.finished) {
            double ex = sx.finishMs - (std::max(0.f, sx.progress - L2) / std::max(0.01f, sx.progress - pp)) * 8.0;
            printf("  🏆🏆🏆 NEW WORLD RECORD!! fin=%dms L1=%dms hc=%d cr=%u exact=%.3fms (ΔWR00=%+.3fms)!!\n",
                   sx.finishMs, sx.lap1Ms, sx.hardCrashes, sx.resultCrashCount, ex, ex - 90983.611);
            if (sx.hardCrashes == 0) saveJson(outPath, win, ex, sx.finishMs);
            return 0;
          }
        }
      }
    }
    return 0;
  }
}
