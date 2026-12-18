/**
 * metal_endgame1636.mm — 16-Core Apple Metal 4 GPU Multi-Island Endgame Optimizer
 *
 * Targets the final [wStart .. finish] window directly for exactFinishMs with hc==0.
 * Maintains dedicated EX-timing islands (shifting EX #4 by -7..+1 ticks to capture
 * extra <200 km/h 2.58x boost ticks!) while co-optimizing 2:0+2:1 short-boost timing
 * (±32 ticks), 5:1 nitro transitions, and steering/drift edges.
 *
 * Build:
 *   clang++ -ObjC++ -std=c++20 -O3 -ffp-contract=off -framework Metal -framework Foundation \
 *     -I. experiments/highway/native/metal_endgame1636.mm -o experiments/highway/native/metal_endgame1636.bin
 */
#import <Foundation/Foundation.h>
#import <Metal/Metal.h>
#include "experiments/highway/native/loader.hpp"
#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>

using namespace sim1636;
using TickVec = std::vector<std::vector<EdgeEvent>>;

struct TrackHeader { int32_t nTris, minCX, minCY, gridW, gridH, nRoute; float trackLength, pad; };
struct AccSnapGPU { uint8_t leftHeld, rightHeld, rawDriftHeld; int8_t rawSteer; uint8_t forwardSource, p0, p1, p2; };
struct EvoParams { int32_t nCands, tStart, maxTicks; float L2; int32_t refStopTick, p0, p1, p2; };
struct EvoCandDesc { int32_t tickBase, nModTicks, evBase, tailStartT; };
struct EvoOut {
  float exactFinishMs, crashProgress;
  int32_t finishMs, lap1Ms, crashTick, totalTicks;
  float endSpeedKmh; int32_t endSl;
  Vec3 endPos, endFwd, endVel;
  float endElapsedMs, endEx; int32_t endDr;
  float endGauge; int32_t endPhysState;
  float endB50, endAngVy, endB44; int32_t endStateRem;
};
struct Rng {
  uint64_t x = 0x9e3779b97f4a7c15ULL;
  inline uint64_t next() { x ^= x << 13; x ^= x >> 7; x ^= x << 17; return x; }
  inline int ri(int a, int b) { return a + (int)(next() % (uint64_t)(b - a + 1)); }
};

static void saveBin(const std::string& bp, const TickVec& ticks) {
  int32_t n = (int32_t)ticks.size(), tot = 0;
  std::vector<int32_t> off(n), cnt(n); std::vector<EdgeEvent> ev;
  for (int i = 0; i < n; ++i) { off[i] = tot; cnt[i] = (int32_t)ticks[i].size(); tot += cnt[i]; ev.insert(ev.end(), ticks[i].begin(), ticks[i].end()); }
  FILE* bf = std::fopen(bp.c_str(), "wb"); if (!bf) return;
  int32_t h[2] = { n, tot };
  std::fwrite(h, 4, 2, bf); std::fwrite(off.data(), 4, n, bf); std::fwrite(cnt.data(), 4, n, bf);
  if (tot > 0) std::fwrite(ev.data(), 2, tot, bf);
  std::fclose(bf);
}

static TickVec loadBin(const std::string& bp) {
  TickStream ts; ts.load(bp.c_str());
  TickVec out(ts.nTicks);
  for (int t = 0; t < ts.nTicks; ++t) out[t].assign(ts.ev.data() + ts.off[t], ts.ev.data() + ts.off[t] + ts.cnt[t]);
  return out;
}

static void saveJson(const std::string& p, const TickVec& ticks, double ex, int fMs) {
  saveBin(p + ".bin", ticks);
  FILE* fp = std::fopen(p.c_str(), "w"); if (!fp) return;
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
      std::fprintf(fp, "{\"action\":%d,\"down\":%s}", (int)ticks[t][j].action, ticks[t][j].down ? "true" : "false");
    }
    std::fputs("]}", fp);
  }
  std::fprintf(fp, "]}\n");
  std::fclose(fp);
}

int main(int argc, char** argv) {
  @autoreleasepool {
    std::string seedPath = "experiments/highway/native/cuda_v3_ticks.bin";
    std::string outPath = "/tmp/out_metal_eg_win.trajectory.json";
    int wStart = 10480;
    int maxGens = 400;
    int maxSecs = 150;
    int perIsland = 512;

    for (int i = 1; i < argc; ++i) {
      std::string a = argv[i];
      if (a == "--seed" && i + 1 < argc) seedPath = argv[++i];
      else if (a == "--out" && i + 1 < argc) outPath = argv[++i];
      else if (a == "--start" && i + 1 < argc) wStart = std::atoi(argv[++i]);
      else if (a == "--gens" && i + 1 < argc) maxGens = std::atoi(argv[++i]);
      else if (a == "--secs" && i + 1 < argc) maxSecs = std::atoi(argv[++i]);
      else if (a == "--per-island" && i + 1 < argc) perIsland = std::atoi(argv[++i]);
    }

    Sim1636 sim; KartState initS{}; std::vector<RefCheck> ch;
    sim.track.loadGeoBin("experiments/highway/native/village_R01_geo.bin");
    loadSceneMeta("experiments/highway/native/scene_meta.bin", sim, initS, ch);
    const float L2 = sim.track.trackLength * 2.f;

    TickVec seed = loadBin(seedPath);
    KartState sStart = initS;
    double bestExact = 1e9;
    {
      KartState s = initS;
      for (int t = 0; t < (int)seed.size(); ++t) {
        if (t == wStart) sStart = s;
        float pp = s.progress;
        sim.stepTick(s, seed[t].data(), (int)seed[t].size());
        if (s.finished && bestExact > 1e8) {
          bestExact = s.finishMs - (std::max(0.f, s.progress - L2) / std::max(0.01f, s.progress - pp)) * 8.0;
        }
      }
    }
    int wLen = (int)seed.size() - wStart + 30;
    TickVec baseW(wLen);
    for (int i = 0; i < wLen && wStart + i < (int)seed.size(); ++i) baseW[i] = seed[wStart + i];

    // Locate EX #4 event inside baseW
    int exLocalT = -1;
    for (int t = 0; t < wLen; ++t) {
      for (auto e : baseW[t]) if (e.action == 8 && e.down == 1) { exLocalT = t; break; }
      if (exLocalT >= 0) break;
    }
    printf("Metal Multi-Island Endgame1636 | seed=%s (exact=%.3fms) | wStart=%d (p=%.1fm) wLen=%d | EX@%d (abs=%d)\n",
           seedPath.c_str(), bestExact, wStart, sStart.progress, wLen, exLocalT, exLocalT >= 0 ? wStart + exLocalT : -1);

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
    int32_t zeroN = 0;
    id<MTLBuffer> bDummy = mk(&zeroN, 16);

    auto runGPU = [&](const std::vector<TickVec>& batch) {
      int B = (int)batch.size();
      std::vector<EvoOut> res(B);
      @autoreleasepool {
        std::vector<EvoCandDesc> descs(B);
        std::vector<int32_t> cOff, cCnt; std::vector<EdgeEvent> cEv;
        for (int i = 0; i < B; ++i) {
          int mL = (int)batch[i].size();
          descs[i] = { (int32_t)cOff.size(), mL, (int32_t)cEv.size(), -1 };
          int32_t lo = 0;
          for (int t = 0; t < mL; ++t) {
            cOff.push_back(lo); cCnt.push_back((int32_t)batch[i][t].size());
            lo += (int32_t)batch[i][t].size();
            cEv.insert(cEv.end(), batch[i][t].begin(), batch[i][t].end());
          }
        }
        id<MTLBuffer> bStart = mk(&sStart, sizeof(KartState));
        id<MTLBuffer> bD = mk(descs.data(), B * sizeof(EvoCandDesc));
        id<MTLBuffer> bCO2 = mk(cOff.data(), cOff.size() * 4);
        id<MTLBuffer> bCC2 = mk(cCnt.data(), cCnt.size() * 4);
        id<MTLBuffer> bCE = mk(cEv.data(), cEv.size() * 2);
        EvoParams ep{ B, wStart, wLen + 20, L2, 0, 0, 0, 0 };
        id<MTLBuffer> bEP = mk(&ep, sizeof(ep));
        id<MTLBuffer> bOut = [dev newBufferWithLength:B * sizeof(EvoOut) options:MTLResourceStorageModeShared];
        id<MTLCommandBuffer> cb = [q commandBuffer];
        id<MTLComputeCommandEncoder> enc = [cb computeCommandEncoder];
        [enc setComputePipelineState:pso];
        [enc setBuffer:bTh offset:0 atIndex:0]; [enc setBuffer:bTun offset:0 atIndex:1];
        [enc setBuffer:bTris offset:0 atIndex:2]; [enc setBuffer:bCO offset:0 atIndex:3];
        [enc setBuffer:bCC offset:0 atIndex:4]; [enc setBuffer:bFT offset:0 atIndex:5];
        [enc setBuffer:bRt offset:0 atIndex:6]; [enc setBuffer:bStart offset:0 atIndex:7];
        [enc setBuffer:bD offset:0 atIndex:8]; [enc setBuffer:bCO2 offset:0 atIndex:9];
        [enc setBuffer:bCC2 offset:0 atIndex:10]; [enc setBuffer:bCE offset:0 atIndex:11];
        [enc setBuffer:bDummy offset:0 atIndex:12]; [enc setBuffer:bDummy offset:0 atIndex:13];
        [enc setBuffer:bDummy offset:0 atIndex:14]; [enc setBuffer:bDummy offset:0 atIndex:15];
        [enc setBuffer:bDummy offset:0 atIndex:16]; [enc setBuffer:bEP offset:0 atIndex:17];
        [enc setBuffer:bOut offset:0 atIndex:18];
        [enc dispatchThreads:MTLSizeMake(B, 1, 1) threadsPerThreadgroup:MTLSizeMake(64, 1, 1)];
        [enc endEncoding]; [cb commit]; [cb waitUntilCompleted];
        std::memcpy(res.data(), bOut.contents, B * sizeof(EvoOut));
      }
      return res;
    };

    // 10 EX-timing islands: shifts -7, -6, -5, -4, -3, -2, -1, 0, +1, plus free-EX island (999)
    std::vector<int> exShifts = { -7, -6, -5, -4, -3, -2, -1, 0, +1, 999 };
    const int nIslands = (int)exShifts.size();
    std::vector<std::vector<TickVec>> islandElites(nIslands);
    for (int isl = 0; isl < nIslands; ++isl) {
      TickVec w = baseW;
      int sh = exShifts[isl];
      if (exLocalT >= 0 && sh != 0 && sh != 999) {
        int nt = std::clamp(exLocalT + sh, 2, wLen - 5);
        std::vector<EdgeEvent> exEvs, keep;
        for (auto e : w[exLocalT]) {
          if (e.action == 8) exEvs.push_back(e); else keep.push_back(e);
        }
        w[exLocalT] = keep;
        for (auto e : exEvs) w[nt].push_back(e);
        // Also move any 8:0 on exLocalT+1..+4
        for (int dt = 1; dt <= 4 && exLocalT + dt < wLen; ++dt) {
          std::vector<EdgeEvent> exOff, k2;
          for (auto e : w[exLocalT + dt]) {
            if (e.action == 8 && e.down == 0) exOff.push_back(e); else k2.push_back(e);
          }
          if (!exOff.empty()) {
            w[exLocalT + dt] = k2;
            int nt2 = std::clamp(nt + dt, 2, wLen - 3);
            for (auto e : exOff) w[nt2].push_back(e);
          }
        }
      }
      islandElites[isl].push_back(w);
      // Also seed an early short-boost variant (shift 2:0+2:1 near t=10628 earlier by -15/-25 ticks)
      for (int sbSh : { -10, -20, -28 }) {
        TickVec w2 = w;
        for (int t = 120; t <= 165 && t < wLen; ++t) {
          int ja = -1, jb = -1;
          for (int q = 0; q < (int)w2[t].size(); ++q) {
            if (w2[t][q].action == 2 && w2[t][q].down == 0) ja = q;
            if (w2[t][q].action == 2 && w2[t][q].down == 1) jb = q;
          }
          if (ja >= 0 && jb >= 0) {
            int nt = std::clamp(t + sbSh, 110, wLen - 5);
            auto e1 = w2[t][std::min(ja, jb)], e2 = w2[t][std::max(ja, jb)];
            w2[t].erase(w2[t].begin() + std::max(ja, jb));
            w2[t].erase(w2[t].begin() + std::min(ja, jb));
            w2[nt].push_back(e1); w2[nt].push_back(e2);
            break;
          }
        }
        islandElites[isl].push_back(std::move(w2));
      }
    }

    Rng rng{ 0x1337c0de90960ULL };
    auto t0 = std::chrono::steady_clock::now();
    std::vector<float> islBestEx(nIslands, 1e9f), islBestProg(nIslands, 0.f);

    for (int gen = 1; gen <= maxGens; ++gen) {
      double el = std::chrono::duration<double>(std::chrono::steady_clock::now() - t0).count();
      if (el > maxSecs) break;

      std::vector<TickVec> batch;
      batch.reserve(nIslands * perIsland);
      for (int isl = 0; isl < nIslands; ++isl) {
        auto& elts = islandElites[isl];
        bool freeEx = (exShifts[isl] == 999);
        for (int k = 0; k < perIsland; ++k) {
          TickVec w = elts[k % elts.size()];
          if (k >= (int)elts.size()) {
            int nM = rng.ri(1, (gen < 80 || islBestEx[isl] > 1e8f) ? 5 : 2);
            int mS = (gen < 80 || islBestEx[isl] > 1e8f) ? 6 : 2;
            for (int m = 0; m < nM; ++m) {
              int t = rng.ri(2, wLen - 35);
              int op = rng.ri(0, 11);
              if (!w[t].empty() && op < 7) {
                int j = rng.ri(0, (int)w[t].size() - 1);
                auto ev = w[t][j];
                if (ev.action == 8) {
                  if (!freeEx) continue;
                  int jPair = -1;
                  for (int q = 0; q < (int)w[t].size(); ++q)
                    if (q != j && w[t][q].action == 8 && w[t][q].down != ev.down) { jPair = q; break; }
                  int nt = std::clamp(t + rng.ri(-4, 4), 2, wLen - 40);
                  if (nt != t) {
                    if (jPair >= 0) {
                      auto e1 = w[t][std::min(j, jPair)], e2 = w[t][std::max(j, jPair)];
                      w[t].erase(w[t].begin() + std::max(j, jPair));
                      w[t].erase(w[t].begin() + std::min(j, jPair));
                      w[nt].push_back(e1); w[nt].push_back(e2);
                    } else { w[t].erase(w[t].begin() + j); w[nt].push_back(ev); }
                  }
                } else if (ev.action == 2) {
                  int jPair = -1;
                  for (int q = 0; q < (int)w[t].size(); ++q)
                    if (q != j && w[t][q].action == 2 && w[t][q].down != ev.down) { jPair = q; break; }
                  if (jPair >= 0) {
                    int nt = std::clamp(t + rng.ri(-12, 12), 2, wLen - 35);
                    if (nt != t) {
                      auto e1 = w[t][std::min(j, jPair)], e2 = w[t][std::max(j, jPair)];
                      w[t].erase(w[t].begin() + std::max(j, jPair));
                      w[t].erase(w[t].begin() + std::min(j, jPair));
                      w[nt].push_back(e1); w[nt].push_back(e2);
                    }
                  }
                } else {
                  int nt = std::clamp(t + rng.ri(-mS, mS), 1, wLen - 35);
                  if (nt != t) { w[t].erase(w[t].begin() + j); w[nt].push_back(ev); }
                }
              } else if (op < 10) {
                uint8_t act = (op == 7) ? 0 : (op == 8 ? 1 : 4);
                int dur = rng.ri(1, 3);
                w[t].push_back({act, 1});
                w[std::min(wLen - 35, t + dur)].push_back({act, 0});
              } else if (op == 10) {
                // Inject 2:0+2:1 short-boost tap!
                w[t].push_back({2, 0}); w[t].push_back({2, 1});
              } else {
                // Inject 2:0+2:1+5:1+5:0 nitro re-fire!
                w[t].push_back({2, 0}); w[t].push_back({2, 1});
                w[t].push_back({5, 1}); w[t].push_back({5, 0});
              }
            }
          }
          batch.push_back(std::move(w));
        }
      }

      auto out = runGPU(batch);
      for (int isl = 0; isl < nIslands; ++isl) {
        int baseIdx = isl * perIsland;
        std::vector<int> ord(perIsland);
        for (int k = 0; k < perIsland; ++k) ord[k] = k;
        auto score = [&](int idx) -> double {
          const auto& o = out[baseIdx + idx];
          if (o.exactFinishMs < 1e8f && o.crashTick >= 999000) return (double)o.exactFinishMs;
          return 1e6 - (double)o.crashProgress - (double)o.endSpeedKmh * 0.05;
        };
        std::sort(ord.begin(), ord.end(), [&](int a, int b) { return score(a) < score(b); });
        islandElites[isl].clear();
        for (int k = 0; k < 12; ++k) islandElites[isl].push_back(batch[baseIdx + ord[k]]);
        const auto& top = out[baseIdx + ord[0]];
        if (top.exactFinishMs < 1e8f && top.crashTick >= 999000) {
          if (top.exactFinishMs < islBestEx[isl]) islBestEx[isl] = top.exactFinishMs;
          if ((double)top.exactFinishMs < bestExact - 0.002) {
            // CPU bit-exact verify before committing!
            TickVec full(seed.begin(), seed.begin() + wStart);
            const auto& winW = batch[baseIdx + ord[0]];
            KartState sx = sStart;
            double cpuEx = 1e9;
            for (int t = 0; t < (int)winW.size(); ++t) {
              float pp = sx.progress;
              sim.stepTick(sx, winW[t].data(), (int)winW[t].size());
              full.push_back(winW[t]);
              if (sx.finished) {
                cpuEx = sx.finishMs - (std::max(0.f, sx.progress - L2) / std::max(0.01f, sx.progress - pp)) * 8.0;
                break;
              }
            }
            if (sx.finished && sx.hardCrashes == 0 && cpuEx < bestExact - 0.002) {
              bestExact = cpuEx;
              saveJson(outPath, full, cpuEx, sx.finishMs);
              printf("  🏆🏆 [Gen %3d | Isl %2d (exSh=%+3d)] NEW RECORD!! fin=%dms L1=%dms hc=%d cr=%u exact=%.3fms (ΔWR00=%+.3fms) | %.1fs\n",
                     gen, isl, exShifts[isl], sx.finishMs, sx.lap1Ms, sx.hardCrashes, sx.resultCrashCount,
                     cpuEx, cpuEx - 90983.611, el);
              fflush(stdout);
            }
          }
        }
        if (top.crashProgress > islBestProg[isl]) islBestProg[isl] = top.crashProgress;
      }

      if (gen == 1 || gen % 25 == 0) {
        printf("[Gen %3d | %5.1fs] best=%.3fms (ΔWR00=%+.3fms) | islands:", gen, el, bestExact, bestExact - 90983.611);
        for (int isl = 0; isl < nIslands; ++isl) {
          if (islBestEx[isl] < 1e8f) printf(" [%+d:%.2f]", exShifts[isl], islBestEx[isl] - 90900.0);
          else printf(" [%+d:%.0fm]", exShifts[isl], islBestProg[isl]);
        }
        printf("\n"); fflush(stdout);
      }
    }
    printf("DONE Metal Multi-Island Endgame1636 | BEST exact=%.3fms (ΔWR00=%+.3fms)\n", bestExact, bestExact - 90983.611);
    return 0;
  }
}
