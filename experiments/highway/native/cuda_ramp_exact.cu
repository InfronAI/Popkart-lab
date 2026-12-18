/**
 * cuda_chainlock1636.cu — Multi-GPU CUDA 12D Chained State-Lock + Full-Race LNS Solver
 *
 * Evaluates B=16,384..32,768 mutated trajectories per generation across ALL CUDA GPUs
 * with 0-ULP bit-exact physics (--fmad=false).
 *
 * Modes:
 *   1. Chain-lock tap@12 (-gain*8 ms: -8ms, -16ms, -24ms, -32ms) with --allow-w-link1
 *   2. Direct full-race multi-window LNS (--lns --seed <in.bin> --secs 120)
 *
 * Build on RunPod:
 *   nvcc -std=c++20 -O3 --fmad=false -ftz=false -prec-div=true -prec-sqrt=true \
 *     -I. experiments/highway/native/cuda/cuda_chainlock1636.cu -o cuda_chainlock1636 -lpthread
 */
#include "experiments/highway/native/loader.hpp"
#include "experiments/highway/native/cuda/sim1636_cuda.cuh"
#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <thread>
#include <vector>

using namespace sim1636;
using TickVec = std::vector<std::vector<EdgeEvent>>;

#define CUDA_CHECK(call) do { \
  cudaError_t err = (call); \
  if (err != cudaSuccess) { \
    fprintf(stderr, "CUDA error at %s:%d: %s\n", __FILE__, __LINE__, cudaGetErrorString(err)); \
    exit(1); \
  } \
} while (0)

using TrackHeader = sim1636_cuda::TrackHeader;
using AccSnapGPU  = sim1636_cuda::AccSnapGPU;
using EvoParams   = sim1636_cuda::EvoParams;
using EvoCandDesc = sim1636_cuda::EvoCandDesc;
using EvoOut      = sim1636_cuda::EvoOut;

struct Rng {
  uint64_t x = 0x123456789abcdef1ULL;
  inline uint64_t next() { x ^= x << 13; x ^= x >> 7; x ^= x << 17; return x; }
  inline int ri(int a, int b) { return a + (int)(next() % (uint64_t)(b - a + 1)); }
};

static void saveBin(const std::string& bp, const TickVec& ticks) {
  int32_t n = (int32_t)ticks.size(), tot = 0;
  std::vector<int32_t> off(n), cnt(n);
  std::vector<EdgeEvent> ev;
  for (int i = 0; i < n; ++i) { off[i] = tot; cnt[i] = (int32_t)ticks[i].size(); tot += cnt[i]; ev.insert(ev.end(), ticks[i].begin(), ticks[i].end()); }
  FILE* bf = std::fopen(bp.c_str(), "wb");
  if (!bf) return;
  int32_t h[2] = { n, tot };
  std::fwrite(h, 4, 2, bf); std::fwrite(off.data(), 4, n, bf); std::fwrite(cnt.data(), 4, n, bf);
  if (tot > 0) std::fwrite(ev.data(), 2, tot, bf);
  std::fclose(bf);
}

static TickVec loadBin(const std::string& bp) {
  TickStream ts;
  if (!ts.load(bp.c_str())) { fprintf(stderr, "Failed to load %s\n", bp.c_str()); exit(1); }
  TickVec out(ts.nTicks);
  for (int t = 0; t < ts.nTicks; ++t) out[t].assign(ts.ev.data() + ts.off[t], ts.ev.data() + ts.off[t] + ts.cnt[t]);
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
    if (tAcc.rawSteer > 0) { if (!s.rightHeld) rec.push_back({1, 1}); rec.push_back({0, 1}); }
    else { if (!s.leftHeld) rec.push_back({0, 1}); rec.push_back({1, 1}); }
  } else {
    if (!s.leftHeld && tAcc.leftHeld) rec.push_back({0, 1});
    if (!s.rightHeld && tAcc.rightHeld) rec.push_back({1, 1});
  }
  return rec;
}

struct GpuDev {
  int id = 0;
  sim1636_cuda::Triangle* dTris = nullptr;
  int32_t *dCO = nullptr, *dCC = nullptr, *dFT = nullptr;
  sim1636_cuda::RoutePt* dRt = nullptr;
  int32_t *dSOff = nullptr, *dSCnt = nullptr;
  sim1636_cuda::EdgeEvent* dSEv = nullptr;
  AccSnapGPU* dSAcc = nullptr;
  int32_t sN = 0;
};

int main(int argc, char** argv) {
  int gain = 1, startLink = 0, endLink = 9999, B = 16384, maxGpus = 0, lnsSecs = 0;
  int lnsMinT = 12, lnsMaxT = 999999;
  int cutStart = -1, cutEnd = -1, gensOverride = 0, linkStep = 270; float gainFrac = 0.0f, gainRamp = -999.0f;
  int slOffsetUntil = -1, skipDoubleT = -1, remFreeUntil = -1;
  int shiftEdgeFrom = -1, shiftEdgeTo = -1;
  bool allowWLink1 = false, allowWAll = false, allowSlSpend = false, lnsMode = false, exGe = false;
  bool leadMode = false; int leadStart = -1, leadEnd = -1; int exactFinStart = -1, exactFinEnd = -1;
  bool relayMode = false; int relayStart = -1, relayEnd = -1, relayStep = 450;
  std::string ckptPath = "chainlock_ckpt.bin";
  std::string resumeBin = "";
  std::string outPath = "out_cuda_wr.trajectory.json";
  std::string seedPath = "experiments/highway/native/wr00_ticks.bin";
  double recordThreshold = 90983.525;

  for (int i = 1; i < argc; ++i) {
    std::string a = argv[i];
    if (a == "--gain" && i + 1 < argc) gain = std::atoi(argv[++i]);
    else if (a == "--gain-frac" && i + 1 < argc) gainFrac = (float)std::atof(argv[++i]);
    else if (a == "--gain-ramp" && i + 1 < argc) gainRamp = (float)std::atof(argv[++i]);
    else if (a == "--start-link" && i + 1 < argc) startLink = std::atoi(argv[++i]);
    else if (a == "--end-link" && i + 1 < argc) endLink = std::atoi(argv[++i]);
    else if (a == "--B" && i + 1 < argc) B = std::atoi(argv[++i]);
    else if (a == "--gens" && i + 1 < argc) gensOverride = std::atoi(argv[++i]);
    else if (a == "--step" && i + 1 < argc) linkStep = std::atoi(argv[++i]);
    else if (a == "--gpus" && i + 1 < argc) maxGpus = std::atoi(argv[++i]);
    else if (a == "--resume" && i + 1 < argc) resumeBin = argv[++i];
    else if (a == "--ckpt" && i + 1 < argc) ckptPath = argv[++i];
    else if (a == "--out" && i + 1 < argc) outPath = argv[++i];
    else if (a == "--seed" && i + 1 < argc) seedPath = argv[++i];
    else if (a == "--threshold" && i + 1 < argc) recordThreshold = std::atof(argv[++i]);
    else if (a == "--allow-w-link1") allowWLink1 = true;
    else if (a == "--allow-w-all") allowWAll = true;
    else if (a == "--allow-sl-spend") allowSlSpend = true;
    else if (a == "--cut-at" && i + 2 < argc) { cutStart = std::atoi(argv[++i]); cutEnd = std::atoi(argv[++i]); }
    else if (a == "--lns") lnsMode = true;
    else if (a == "--exact-fin" && i + 1 < argc) { exactFinStart = std::atoi(argv[++i]); }
    else if (a == "--exact-end" && i + 1 < argc) { exactFinEnd = std::atoi(argv[++i]); }
    else if (a == "--lead-window" && i + 2 < argc) { leadMode = true; leadStart = std::atoi(argv[++i]); leadEnd = std::atoi(argv[++i]); }
    else if (a == "--relay-chain" && i + 2 < argc) { relayMode = true; relayStart = std::atoi(argv[++i]); relayEnd = std::atoi(argv[++i]); }
    else if (a == "--relay-step" && i + 1 < argc) { relayStep = std::atoi(argv[++i]); }
    else if (a == "--secs" && i + 1 < argc) lnsSecs = std::atoi(argv[++i]);
    else if (a == "--lns-range" && i + 2 < argc) { lnsMinT = std::atoi(argv[++i]); lnsMaxT = std::atoi(argv[++i]); }
    else if (a == "--sl-offset-until" && i + 1 < argc) slOffsetUntil = std::atoi(argv[++i]);
    else if (a == "--skip-double" && i + 1 < argc) skipDoubleT = std::atoi(argv[++i]);
    else if (a == "--rem-free-until" && i + 1 < argc) remFreeUntil = std::atoi(argv[++i]);
    else if (a == "--ex-ge") exGe = true;
    else if (a == "--shift-edge" && i + 2 < argc) { shiftEdgeFrom = std::atoi(argv[++i]); shiftEdgeTo = std::atoi(argv[++i]); }
  }

  int nGpus = 0;
  CUDA_CHECK(cudaGetDeviceCount(&nGpus));
  if (maxGpus > 0 && maxGpus < nGpus) nGpus = maxGpus;

  Sim1636 sim;
  KartState initS{};
  std::vector<RefCheck> ch;
  sim.track.loadGeoBin("experiments/highway/native/village_R01_geo.bin");
  loadSceneMeta("experiments/highway/native/scene_meta.bin", sim, initS, ch);
  const float L2 = sim.track.trackLength * 2.f;

  TickVec seed = loadBin(seedPath);
  std::vector<AccSnapGPU> seedAccs(seed.size());
  std::vector<KartState> seedCk(seed.size());
  double seedExact = 1e9;
  {
    KartState s = initS;
    for (size_t t = 0; t < seed.size(); ++t) {
      seedCk[t] = s;
      seedAccs[t] = { (uint8_t)s.leftHeld, (uint8_t)s.rightHeld, (uint8_t)s.rawDriftHeld,
                      s.rawSteer, s.forwardSource, 0, 0, 0 };
      float pp = s.progress;
      sim.stepTick(s, seed[t].data(), (int)seed[t].size());
      if (s.finished && seedExact > 1e8) {
        seedExact = s.finishMs - (std::max(0.f, s.progress - L2) / std::max(0.01f, s.progress - pp)) * 8.0;
      }
    }
  }
  printf("CUDA Multi-GPU ChainLock/LNS (%d GPUs, B=%d) | seed=%s (exact=%.3fms)\n",
         nGpus, B, seedPath.c_str(), seedExact);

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
    for (auto e : tailSeed[shiftEdgeFrom]) { if (e.action == 2 || e.action == 5) moved0.push_back(e); else keep0.push_back(e); }
    for (auto e : tailSeed[shiftEdgeFrom + 1]) { if (e.action == 5) moved1.push_back(e); else keep1.push_back(e); }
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
  for (int i = 0; i < sN; ++i) { sOff[i] = totS; sCnt[i] = (int32_t)tailSeed[i].size(); totS += sCnt[i]; sEv.insert(sEv.end(), tailSeed[i].begin(), tailSeed[i].end()); }

  TrackHeader th{ (int32_t)sim.track.tris.size(), sim.track.minCX, sim.track.minCY, sim.track.gridW, sim.track.gridH, (int32_t)sim.track.route.size(), sim.track.trackLength, 0.f };
  sim1636_cuda::Tuning1636 tun{};
  std::memcpy(&tun, &sim.tun, sizeof(tun));

  std::vector<GpuDev> gpus(nGpus);
  for (int g = 0; g < nGpus; ++g) {
    gpus[g].id = g; gpus[g].sN = sN;
    CUDA_CHECK(cudaSetDevice(g));
    auto up = [&](const void* src, size_t bytes) {
      void* p = nullptr;
      CUDA_CHECK(cudaMalloc(&p, std::max<size_t>(bytes, 16)));
      if (bytes > 0) CUDA_CHECK(cudaMemcpy(p, src, bytes, cudaMemcpyHostToDevice));
      return p;
    };
    gpus[g].dTris = (sim1636_cuda::Triangle*)up(sim.track.tris.data(), sim.track.tris.size() * sizeof(Triangle));
    gpus[g].dCO   = (int32_t*)up(sim.track.cellOffsets.data(), sim.track.cellOffsets.size() * 4);
    gpus[g].dCC   = (int32_t*)up(sim.track.cellCounts.data(), sim.track.cellCounts.size() * 4);
    gpus[g].dFT   = (int32_t*)up(sim.track.flatTris.data(), sim.track.flatTris.size() * 4);
    gpus[g].dRt   = (sim1636_cuda::RoutePt*)up(sim.track.route.data(), sim.track.route.size() * sizeof(RoutePt));
    gpus[g].dSOff = (int32_t*)up(sOff.data(), sN * 4);
    gpus[g].dSCnt = (int32_t*)up(sCnt.data(), sN * 4);
    gpus[g].dSEv  = (sim1636_cuda::EdgeEvent*)up(sEv.data(), sEv.size() * 2);
    gpus[g].dSAcc = (AccSnapGPU*)up(seedAccs.data(), sN * sizeof(AccSnapGPU));
  }

  auto runMultiGPU = [&](const KartState& startS, int tStart, const std::vector<TickVec>& batch,
                         const std::vector<int>& tails, int maxTicks) {
    int nAll = (int)batch.size();
    std::vector<EvoOut> res(nAll);
    sim1636_cuda::KartState kStart{};
    std::memcpy(&kStart, &startS, sizeof(kStart));

    std::vector<std::thread> workers;
    workers.reserve(nGpus);
    for (int g = 0; g < nGpus; ++g) {
      int i0 = (nAll * g) / nGpus;
      int i1 = (nAll * (g + 1)) / nGpus;
      int cnt = i1 - i0;
      if (cnt <= 0) continue;
      workers.emplace_back([&, g, i0, cnt]() {
        CUDA_CHECK(cudaSetDevice(g));
        auto& ctx = gpus[g];
        std::vector<EvoCandDesc> descs(cnt);
        std::vector<int32_t> cOff, cCnt;
        std::vector<EdgeEvent> cEv;
        for (int i = 0; i < cnt; ++i) {
          const auto& w = batch[i0 + i];
          int mL = (int)w.size();
          descs[i] = { (int32_t)cOff.size(), mL, (int32_t)cEv.size(), tails[i0 + i] };
          int32_t lo = 0;
          for (int t = 0; t < mL; ++t) {
            cOff.push_back(lo); cCnt.push_back((int32_t)w[t].size());
            lo += (int32_t)w[t].size();
            cEv.insert(cEv.end(), w[t].begin(), w[t].end());
          }
        }
        auto up = [&](const void* src, size_t bytes) {
          void* p = nullptr;
          CUDA_CHECK(cudaMalloc(&p, std::max<size_t>(bytes, 16)));
          if (bytes > 0) CUDA_CHECK(cudaMemcpy(p, src, bytes, cudaMemcpyHostToDevice));
          return p;
        };
        auto* dD   = (EvoCandDesc*)up(descs.data(), descs.size() * sizeof(EvoCandDesc));
        auto* dCO2 = (int32_t*)up(cOff.data(), cOff.size() * 4);
        auto* dCC2 = (int32_t*)up(cCnt.data(), cCnt.size() * 4);
        auto* dCE  = (sim1636_cuda::EdgeEvent*)up(cEv.data(), cEv.size() * 2);
        EvoOut* dOut = nullptr;
        CUDA_CHECK(cudaMalloc(&dOut, (size_t)cnt * sizeof(EvoOut)));

        EvoParams ep{ cnt, tStart, maxTicks, L2, 0, 0, 0, 0 };
        int blk = 128;
        int grd = (cnt + blk - 1) / blk;
        sim1636_cuda::eval_window_batch<<<grd, blk>>>(
          th, tun, ctx.dTris, ctx.dCO, ctx.dCC, ctx.dFT, ctx.dRt,
          kStart, dD, dCO2, dCC2, dCE,
          ctx.dSOff, ctx.dSCnt, ctx.dSEv, ctx.dSAcc, ctx.sN, ep, dOut);
        CUDA_CHECK(cudaMemcpy(res.data() + i0, dOut, (size_t)cnt * sizeof(EvoOut), cudaMemcpyDeviceToHost));
        cudaFree(dD); cudaFree(dCO2); cudaFree(dCC2); cudaFree(dCE); cudaFree(dOut);
      });
    }
    for (auto& w : workers) w.join();
    return res;
  };



  if (exactFinStart >= 0 && exactFinStart < (int)seed.size() - 20) {
    int wStart = exactFinStart;
    int wEnd = (int)seed.size();
    int wLen = (exactFinEnd > wStart + 20 && exactFinEnd < wEnd) ? (exactFinEnd - wStart) : (wEnd - wStart);
    int gens = (gensOverride > 0) ? gensOverride : 120;
    TickVec srcBin = resumeBin.empty() ? seed : loadBin(resumeBin);
    KartState sStart = initS;
    for (int t = 0; t < wStart && t < (int)srcBin.size(); ++t) sim.stepTick(sStart, srcBin[t].data(), (int)srcBin[t].size());
    TickVec baseW;
    for (int t = wStart; t < (int)srcBin.size(); ++t) baseW.push_back(srcBin[t]);
    // Pad 6 extra empty ticks so candidates slightly slower/faster still finish cleanly
    for (int k = 0; k < 45; ++k) baseW.push_back({});
    int mLen = (int)baseW.size();
    std::vector<TickVec> elites = { baseW };
    std::vector<int> noTail(B, -1);
    Rng rng{ 0x5544332211009988ULL ^ ((uint64_t)wStart << 13) };
    auto t0 = std::chrono::steady_clock::now();
    double bestEx = resumeBin.empty() ? seedExact : 1e9;
    int bestCrashRel = wLen - 3;
    int lastClean = 0; bool lastHadCrash = false;
    printf("EXACT-FINISH GA [%d..%d] (len=%d, B=%d, gens=%d) | seedExact=%.3fms\n", wStart, wEnd, wLen, B, gens, seedExact);
    fflush(stdout);

    for (int gen = 1; gen <= gens; ++gen) {
      std::vector<TickVec> batch(B);
      {
        int nThr = 16;
        uint64_t rSeed = rng.next();
        std::vector<std::thread> ths;
        for (int ti = 0; ti < nThr; ++ti) {
          int i0 = (B * ti) / nThr, i1 = (B * (ti + 1)) / nThr;
          ths.emplace_back([&, ti, i0, i1]() {
            Rng lr{ rSeed ^ (0x9e3779b97f4a7c15ULL * (uint64_t)(ti + 1)) };
            for (int i = i0; i < i1; ++i) {
              TickVec w = elites[i % elites.size()];
              if (i >= (int)elites.size()) {
                int rMode = lr.ri(0, 9);
                if (rMode == 0 && wLen > 50) {
                  // Macro block-shift: either boost/EX (2,5,8) or ALL events in [a..b2] by +/-1..45 ticks
                  int a = lr.ri(2, std::max(3, wLen - 35));
                  int b2 = std::min(wLen - 3, a + lr.ri(15, std::max(15, std::min(320, wLen - a - 3))));
                  int maxDt = (lr.ri(0, 2) == 0) ? 45 : 12;
                  int dt = lr.ri(-maxDt, maxDt);
                  bool allActs = (lr.ri(0, 1) == 0);
                  if (dt != 0) {
                    std::vector<std::pair<int, EdgeEvent>> mv;
                    for (int k = a; k <= b2; ++k) {
                      std::vector<EdgeEvent> keep;
                      for (auto e : w[k]) {
                        bool isBoost = (e.action == 2 || e.action == 5 || (e.action == 8 && wStart + k >= 10400));
                        if (allActs ? (e.action != 8 || wStart + k >= 10400) : isBoost) mv.push_back({k + dt, e});
                        else keep.push_back(e);
                      }
                      w[k] = std::move(keep);
                    }
                    for (auto& pr : mv) w[std::clamp(pr.first, 1, wLen - 2)].push_back(pr.second);
                  }
                } else if (rMode == 1 && wLen > 40) {
                  // Macro-jump a Nitro(5) / W-tap(2) / EX(8) cluster together by +/-1..55 ticks + local steer adjust
                  int t = lr.ri(2, wLen - 3);
                  int foundT = -1; uint8_t targetAct = 5;
                  for (int tries = 0; tries < 24 && foundT < 0; ++tries) {
                    int pt = lr.ri(2, wLen - 3);
                    for (auto e : w[pt]) {
                      if (e.action == 5 || e.action == 2 || (e.action == 8 && wStart + pt >= 10400)) {
                        foundT = pt; targetAct = e.action; break;
                      }
                    }
                  }
                  if (foundT >= 0) {
                    int dt = lr.ri(-55, 55);
                    if (dt != 0) {
                      std::vector<std::pair<int, EdgeEvent>> mv;
                      int c0 = std::max(1, foundT - 1), c1 = std::min(wLen - 2, foundT + 2);
                      for (int k = c0; k <= c1; ++k) {
                        std::vector<EdgeEvent> keep;
                        for (auto e : w[k]) {
                          if (e.action == targetAct) mv.push_back({k + dt, e});
                          else keep.push_back(e);
                        }
                        w[k] = std::move(keep);
                      }
                      if (lr.ri(0, 7) != 0) { // 7/8 shift, 1/8 delete W-tap/nitro
                        for (auto& pr : mv) w[std::clamp(pr.first, 1, wLen - 2)].push_back(pr.second);
                      }
                    }
                  } else if (allowWAll) {
                    w[t].push_back({2, 0}); w[t].push_back({2, 1});
                  }
                  // Add 1..2 steering/drift micro-tweaks near the jump
                  int nAdj = lr.ri(1, 2);
                  int ctr = (foundT >= 0) ? foundT : t;
                  for (int m = 0; m < nAdj; ++m) {
                    int mt = std::clamp(ctr + lr.ri(-40, 80), 2, wLen - 3);
                    uint8_t act = (uint8_t)(lr.ri(0, 2) == 0 ? 4 : lr.ri(0, 1));
                    int dur = lr.ri(1, 3);
                    w[mt].push_back({act, 1}); w[std::min(wLen - 2, mt + dur)].push_back({act, 0});
                  }
                } else if (rMode == 2 && elites.size() >= 4 && wLen > 80) {
                  // Elite crossover: combine improvements from two disjoint sub-windows!
                  const auto& other = elites[lr.ri(0, (int)elites.size() - 1)];
                  int sp = lr.ri(20, wLen - 20);
                  for (int k = sp; k < wLen; ++k) w[k] = other[k];
                } else {
                  int nM = lr.ri(1, gen < gens / 2 ? 6 : (gen < 4 * gens / 5 ? 3 : 1));
                  int mS = gen < gens / 2 ? 8 : (gen < 4 * gens / 5 ? 3 : 1);
                  // If no clean finishers yet, focus 85% of mutations right before bestCrashRel to dodge the wall!
                  int z0 = 2, z1 = wLen - 3;
                  if (lastClean == 0 && lastHadCrash && lr.ri(0, 9) < 8) {
                    z0 = std::max(2, bestCrashRel - 160);
                    z1 = std::min(wLen - 3, std::max(z0 + 4, bestCrashRel + 5));
                  } else if (lr.ri(0, 1) == 0 && wLen > 350) {
                    z0 = lr.ri(2, wLen - 310);
                    z1 = std::min(wLen - 3, z0 + 300);
                  }
                  for (int m = 0; m < nM; ++m) {
                    int t = lr.ri(z0, z1);
                    if (!w[t].empty() && lr.ri(0, 2) > 0) {
                      int j = lr.ri(0, (int)w[t].size() - 1); auto ev = w[t][j];
                      if (ev.action == 8 && wStart + t < 10400) continue;
                      int nt = std::clamp(t + lr.ri(-mS, mS), 1, wLen - 2);
                      if (nt == t) continue;
                      if (ev.action == 2 || ev.action == 5 || ev.action == 8) {
                        std::vector<EdgeEvent> moved, stay;
                        for (auto e : w[t]) { if (e.action == ev.action) moved.push_back(e); else stay.push_back(e); }
                        w[t] = std::move(stay); w[nt].insert(w[nt].end(), moved.begin(), moved.end());
                      } else {
                        w[t].erase(w[t].begin() + j); w[nt].push_back(ev);
                      }
                    } else {
                      int r = lr.ri(0, allowWAll ? 10 : 7);
                      if (r == 8 && allowWAll) {
                        w[t].push_back({2, 0}); w[t].push_back({2, 1});
                      } else if (r >= 9 && allowWAll) {
                        w[t].push_back({5, 1}); w[std::min(wLen - 2, t + 2)].push_back({5, 0});
                      } else {
                        uint8_t act = (r < 3) ? 0 : (r < 6 ? 1 : 4);
                        int dur = lr.ri(1, gen < gens / 2 ? 3 : 1);
                        w[t].push_back({act, 1}); w[std::min(wLen - 2, t + dur)].push_back({act, 0});
                      }
                    }
                  }
                }
              }
              batch[i] = std::move(w);
            }
          });
        }
        for (auto& th : ths) th.join();
      }
      auto out = runMultiGPU(sStart, wStart, batch, noTail, mLen);
      std::vector<float> sc(B);
      int nClean = 0;
      for (int i = 0; i < B; ++i) {
        if (out[i].exactFinishMs < 1e8f && out[i].crashTick >= 999000) {
          sc[i] = out[i].exactFinishMs;
          nClean++;
        } else {
          sc[i] = 1e6f - out[i].crashProgress;
        }
      }
      std::vector<int> ord(B); for (int i = 0; i < B; ++i) ord[i] = i;
      std::nth_element(ord.begin(), ord.begin() + 32, ord.end(), [&](int a, int b) { return sc[a] < sc[b]; });
      std::sort(ord.begin(), ord.begin() + 32, [&](int a, int b) { return sc[a] < sc[b]; });
      elites.clear(); for (int i = 0; i < 32; ++i) elites.push_back(batch[ord[i]]);
      lastClean = nClean;
      lastHadCrash = (nClean == 0 && out[ord[0]].crashTick < 999000);
      if (lastHadCrash) bestCrashRel = std::clamp(out[ord[0]].crashTick - wStart, 4, wLen - 3);
      else bestCrashRel = wLen - 3;
      bool improved = (nClean > 0 && sc[ord[0]] < (float)bestEx - 0.002f);
      if (improved || gen == 1 || gen % 15 == 0 || gen == gens) {
        double sec = std::chrono::duration<double>(std::chrono::steady_clock::now() - t0).count();
        if (improved) {
          bestEx = sc[ord[0]];
          TickVec win(srcBin.begin(), srcBin.begin() + wStart);
          KartState sx = initS;
          for (const auto& tk : win) sim.stepTick(sx, tk.data(), (int)tk.size());
          for (const auto& tk : elites[0]) {
            float pp = sx.progress;
            sim.stepTick(sx, tk.data(), (int)tk.size());
            win.push_back(tk);
            if (sx.finished) {
              double ex = sx.finishMs - (std::max(0.f, sx.progress - L2) / std::max(0.01f, sx.progress - pp)) * 8.0;
              bestEx = ex;
              printf("  🏆 [Gen %3d | %5.1fs] NEW BEST!! fin=%dms L1=%dms exact=%.3fms (ΔWR00=%+.3fms) clean=%d/%d\n",
                     gen, sec, sx.finishMs, sx.lap1Ms, ex, ex - 90983.611, nClean, B);
              fflush(stdout);
              if (sx.hardCrashes == 0 && !outPath.empty()) saveJson(outPath, win, ex, sx.finishMs);
              break;
            }
          }
        } else {
          printf("  [Gen %3d | %5.1fs] bestExact=%.3fms clean=%d/%d bestP=%.2fm crT=%d\n", gen, sec, bestEx, nClean, B, out[ord[0]].crashProgress, out[ord[0]].crashTick);
          fflush(stdout);
        }
      }
    }
    return 0;
  }

  if (relayMode) {
    // MODE R: Cumulative Multi-Sector Relay-Chain Solver (progress-matched spatial corridor, zero forced ramp!)
    int rStart = std::clamp(relayStart, 12, (int)seed.size() - 200);
    int rEnd   = std::clamp(relayEnd, rStart + 150, (int)seed.size() - 15);
    std::vector<int> pts;
    pts.push_back(rStart);
    int curP = rStart + relayStep;
    while (curP < rEnd - 180) {
      int bestT = curP;
      for (int off = 0; off <= 120; ++off) {
        int c1 = curP + off, c2 = curP - off;
        if (c1 < rEnd - 100 && seedCk[c1].grounded && !seedCk[c1].activeDrift && !seedCk[c1].instantAccelerationActive) { bestT = c1; break; }
        if (c2 > pts.back() + 180 && seedCk[c2].grounded && !seedCk[c2].activeDrift && !seedCk[c2].instantAccelerationActive) { bestT = c2; break; }
      }
      pts.push_back(bestT);
      curP = bestT + relayStep;
    }
    pts.push_back(rEnd);
    int gens = gensOverride > 0 ? gensOverride : 100;
    printf("RELAY-CHAIN [%d..%d] (%zu sectors, step=%d, B=%d, gens=%d, gpus=%d) | seedExact=%.3fms\n",
           rStart, rEnd, pts.size() - 1, relayStep, B, gens, nGpus, seedExact);
    fflush(stdout);

    TickVec cur = seed;
    if (!resumeBin.empty()) cur = loadBin(resumeBin);
    double bestFinEx = seedExact;
    Rng rng{ 0x771199aabbccdde1ULL ^ (uint64_t)rStart };
    int curShift = 0;

    for (size_t si = 0; si + 1 < pts.size(); ++si) {
      int wStart = (si == 0) ? pts[0] : std::clamp(pts[si] - curShift, pts[0], (int)cur.size() - 80);
      int tgtRefT = pts[si + 1];
      int wEnd = std::clamp(tgtRefT - curShift, wStart + 120, (int)cur.size() - 2);
      int wLen = wEnd - wStart;
      if (wLen < 60) continue;

      int lookA = std::min(180, (int)seed.size() - 2 - tgtRefT);
      int scoreRefT = tgtRefT + lookA;
      KartState sStart = initS;
      for (int t = 0; t < wStart; ++t) sim.stepTick(sStart, cur[t].data(), (int)cur[t].size());
      const KartState& baseTgt = seedCk[scoreRefT];
      float baseSpd = std::sqrt(baseTgt.vel.x*baseTgt.vel.x + baseTgt.vel.y*baseTgt.vel.y + baseTgt.vel.z*baseTgt.vel.z) * 3.6f;

      printf("\n=== RELAY SECTOR %zu/%zu: [%d..%d] (+%d lookahead -> ref[%d]) (p=%.1f..%.1fm, curShift=%+d) ===\n",
             si + 1, pts.size() - 1, wStart, wEnd, lookA, scoreRefT, sStart.progress, baseTgt.progress, curShift);
      fflush(stdout);

      std::vector<TickVec> elites;
      elites.push_back(TickVec(cur.begin() + wStart, cur.begin() + wEnd));
      std::vector<int> evalTails(B, tgtRefT);
      auto tS0 = std::chrono::steady_clock::now();

      for (int gen = 1; gen <= gens; ++gen) {
        std::vector<TickVec> batch(B);
        {
          int nThr = 16;
          uint64_t rSeed = rng.next();
          std::vector<std::thread> ths;
          for (int ti = 0; ti < nThr; ++ti) {
            int i0 = (B * ti) / nThr, i1 = (B * (ti + 1)) / nThr;
            ths.emplace_back([&, ti, i0, i1]() {
              Rng lr{ rSeed ^ (0x9e3779b97f4a7c15ULL * (uint64_t)(ti + 1)) };
              for (int i = i0; i < i1; ++i) {
                TickVec w = elites[i % elites.size()];
                if (i >= (int)elites.size()) {
                  int rMode = lr.ri(0, 12);
                  if (rMode == 0 && wLen > 40) {
                    int a = lr.ri(2, std::max(3, wLen - 30));
                    int b2 = std::min(wLen - 3, a + lr.ri(20, std::max(20, std::min(200, wLen - a - 3))));
                    int dt = lr.ri(-6, 6);
                    if (dt != 0) {
                      std::vector<std::pair<int, EdgeEvent>> mv;
                      for (int k = a; k <= b2; ++k) {
                        std::vector<EdgeEvent> keep;
                        for (auto e : w[k]) { if (e.action == 2 || e.action == 5) mv.push_back({k + dt, e}); else keep.push_back(e); }
                        w[k] = std::move(keep);
                      }
                      for (auto& pr : mv) w[std::clamp(pr.first, 1, wLen - 2)].push_back(pr.second);
                    }
                  } else if (rMode == 1 && wLen > 60) {
                    int a = lr.ri(2, std::max(3, wLen - 40));
                    int b2 = std::min(wLen - 3, a + lr.ri(30, std::max(30, std::min(260, wLen - a - 3))));
                    int dt = lr.ri(-8, 8);
                    if (dt != 0) {
                      std::vector<std::pair<int, EdgeEvent>> mv;
                      for (int k = a; k <= b2; ++k) {
                        std::vector<EdgeEvent> keep;
                        for (auto e : w[k]) { if (e.action != 8) mv.push_back({k + dt, e}); else keep.push_back(e); }
                        w[k] = std::move(keep);
                      }
                      for (auto& pr : mv) w[std::clamp(pr.first, 1, wLen - 2)].push_back(pr.second);
                    }
                  } else if (rMode == 2 && wLen > 20) {
                    int t = lr.ri(2, wLen - 4);
                    int op = lr.ri(0, 3);
                    if (op == 0) { w[t].push_back({5, 1}); w[std::min(wLen - 2, t + 1)].push_back({5, 0}); }
                    else if (op == 1 && allowWAll) { w[t].push_back({2, 0}); w[t].push_back({2, 1}); }
                    else if (op == 2) {
                      for (int k = std::max(1, t - 15); k <= std::min(wLen - 2, t + 15); ++k) {
                        bool er = false;
                        for (auto it = w[k].begin(); it != w[k].end(); ++it) {
                          if (it->action == 5 || it->action == 4) { w[k].erase(it); er = true; break; }
                        }
                        if (er) break;
                      }
                    } else {
                      int dur = lr.ri(4, 16);
                      w[t].push_back({4, 1}); w[std::min(wLen - 2, t + dur)].push_back({4, 0});
                    }
                  } else if (rMode == 3 && wLen > 70) {
                    std::vector<int> nTicks;
                    for (int k = 4; k < wLen - 4; ++k) for (auto e : w[k]) if (e.action == 5 && e.down == 1) { nTicks.push_back(k); break; }
                    if (!nTicks.empty()) {
                      int t0n = nTicks[lr.ri(0, (int)nTicks.size() - 1)];
                      int dt = (lr.ri(0, 3) > 0) ? lr.ri(8, 55) : -lr.ri(8, 35);
                      int t1n = std::clamp(t0n + dt, 2, wLen - 3);
                      if (t1n != t0n) {
                        auto mvAct = [&](int fromT, int toT, bool moveW) {
                          std::vector<EdgeEvent> keep, mv;
                          for (auto e : w[fromT]) { if (e.action == 5 || (moveW && e.action == 2)) mv.push_back(e); else keep.push_back(e); }
                          w[fromT] = std::move(keep); w[toT].insert(w[toT].end(), mv.begin(), mv.end());
                        };
                        mvAct(t0n, t1n, true);
                        if (t0n + 1 < wLen - 2) mvAct(t0n + 1, std::clamp(t1n + 1, 2, wLen - 2), false);
                      }
                    }
                  } else if (rMode == 4 && allowWAll && wLen > 160) {
                    int t1 = lr.ri(2, std::max(3, wLen - 150));
                    w[t1].push_back({2, 0}); w[t1].push_back({2, 1});
                    int t2 = std::min(wLen - 3, t1 + lr.ri(58, 66));
                    w[t2].push_back({5, 1}); w[std::min(wLen - 2, t2 + 1)].push_back({5, 0});
                    if (t2 + 112 < wLen - 2) {
                      int t3 = t2 + lr.ri(78, 112);
                      w[t3].push_back({5, 1}); w[std::min(wLen - 2, t3 + 1)].push_back({5, 0});
                    }
                  } else {
                    int nM = lr.ri(1, gen < gens / 3 ? 5 : (gen < 2 * gens / 3 ? 2 : 1));
                    int mS = gen < gens / 3 ? 5 : (gen < 2 * gens / 3 ? 2 : 1);
                    for (int m = 0; m < nM; ++m) {
                      int t = lr.ri(2, wLen - 3);
                      if (!w[t].empty() && lr.ri(0, 2) > 0) {
                        int j = lr.ri(0, (int)w[t].size() - 1); auto ev = w[t][j];
                        if (ev.action == 8 && wEnd < 11200) continue;
                        int nt = std::clamp(t + lr.ri(-mS, mS), 1, wLen - 2);
                        if (nt == t) continue;
                        if (ev.action == 2) {
                          std::vector<EdgeEvent> moved, stay;
                          for (auto e : w[t]) { if (e.action == 2) moved.push_back(e); else stay.push_back(e); }
                          bool hd = false, hu = false;
                          for (auto e : moved) { if (e.down) hd = true; else hu = true; }
                          if (hd && hu) { w[t] = std::move(stay); w[nt].insert(w[nt].end(), moved.begin(), moved.end()); }
                        } else { w[t].erase(w[t].begin() + j); w[nt].push_back(ev); }
                      } else {
                        int r = lr.ri(0, allowWAll ? 9 : 7);
                        if (r >= 8 && allowWAll) { w[t].push_back({2, 0}); w[t].push_back({2, 1}); }
                        else {
                          uint8_t act = (r < 3) ? 0 : (r < 6 ? 1 : 4);
                          int dur = lr.ri(1, gen < gens / 2 ? 3 : 1);
                          w[t].push_back({act, 1}); w[std::min(wLen - 2, t + dur)].push_back({act, 0});
                        }
                      }
                    }
                  }
                }
                batch[i] = std::move(w);
              }
            });
          }
          for (auto& th : ths) th.join();
        }
        auto out = runMultiGPU(sStart, wStart, batch, evalTails, wLen + lookA);
        std::vector<float> sc(B);
        float mPerTick = std::max(0.25f, (baseSpd / 3.6f) * 0.008f);
        for (int i = 0; i < B; ++i) {
          const auto& o = out[i];
          if (o.crashTick < 999000) { sc[i] = 1e6f - o.crashProgress; continue; }
          float al = o.crashProgress - baseTgt.progress;
          if (al > 10.f || al < -6.f) { sc[i] = 1e6f; continue; }
          int dTicks = std::clamp((int)std::round(al / mPerTick), -4, 10);
          int refIdx = std::clamp(scoreRefT + dTicks, 0, (int)seedCk.size() - 1);
          const KartState& refM = seedCk[refIdx];
          float dx = o.endPos.x - refM.pos.x, dyP = o.endPos.y - refM.pos.y, dz = o.endPos.z - refM.pos.z;
          if (std::fabs(dyP) > 0.30f) { sc[i] = 1e6f; continue; }
          float lt = dx * refM.right.x + dyP * refM.right.y + dz * refM.right.z;
          float fdot = o.endFwd.x * refM.forward.x + o.endFwd.y * refM.forward.y + o.endFwd.z * refM.forward.z;
          float dy = std::acos(std::clamp(fdot, -1.f, 1.f)) * 57.2958f;
          float spd = std::sqrt(o.endVel.x*o.endVel.x + o.endVel.y*o.endVel.y + o.endVel.z*o.endVel.z) * 3.6f;
          float refMSpd = std::sqrt(refM.vel.x*refM.vel.x + refM.vel.y*refM.vel.y + refM.vel.z*refM.vel.z) * 3.6f;
          float dSpd = spd - refMSpd;
          int refMSl = Sim1636::nitroCount(refM);
          float slPen = (o.endSl < refMSl) ? (float)(refMSl - o.endSl) * 800.f : 0.f;
          float exPen = std::max(0.f, refM.instantGauge - o.endEx) * 3.0f;
          float stPen = (o.endPhysState == 0 && refM.physicsState != 0) ? 250.f : 0.f;
          float remPen = (refM.stateRemainingMs > 200 && o.endStateRem < refM.stateRemainingMs - 250)
                         ? (float)(refM.stateRemainingMs - o.endStateRem - 250) * 0.25f : 0.f;
          float ltPen = std::max(0.f, std::fabs(lt) - 0.12f) * 320.f + std::fabs(lt) * 60.f;
          float dyPen = std::max(0.f, dy - 0.4f) * 100.f + dy * 18.f;
          float gPen  = std::max(0.f, refM.committedGauge - o.endGauge) * 0.015f;
          sc[i] = -al * 260.f - dSpd * 10.f + slPen + exPen + stPen + remPen + ltPen + dyPen + gPen;
        }
        std::vector<int> ord(B); for (int i = 0; i < B; ++i) ord[i] = i;
        std::nth_element(ord.begin(), ord.begin() + 32, ord.end(), [&](int a, int b) { return sc[a] < sc[b]; });
        std::sort(ord.begin(), ord.begin() + 32, [&](int a, int b) { return sc[a] < sc[b]; });
        elites.clear(); for (int i = 0; i < 32; ++i) elites.push_back(batch[ord[i]]);
        if (gen == 1 || gen % 25 == 0 || gen == gens) {
          const auto& o = out[ord[0]];
          float al = o.crashProgress - baseTgt.progress;
          int dTicks = std::clamp((int)std::round(al / mPerTick), -4, 10);
          const KartState& refM = seedCk[std::clamp(scoreRefT + dTicks, 0, (int)seedCk.size() - 1)];
          float dx = o.endPos.x - refM.pos.x, dyP = o.endPos.y - refM.pos.y, dz = o.endPos.z - refM.pos.z;
          float lt = dx * refM.right.x + dyP * refM.right.y + dz * refM.right.z;
          float spd = std::sqrt(o.endVel.x*o.endVel.x + o.endVel.y*o.endVel.y + o.endVel.z*o.endVel.z) * 3.6f;
          float refMSpd = std::sqrt(refM.vel.x*refM.vel.x + refM.vel.y*refM.vel.y + refM.vel.z*refM.vel.z) * 3.6f;
          double cumMs = (double)al / std::max(30.0, (double)baseSpd / 3.6) * 1000.0 + curShift * 8.0;
          printf("  [Gen %3d] cumLead=%+6.2fms (al=%+.3fm lt=%+.3fm dSpd=%+5.2f) sl=%d(%d) st=%d(%d) rem=%d(%d) ex=%.0f(%.0f) sc=%.1f | %.1fs\n",
                 gen, cumMs, al, lt, spd - refMSpd, o.endSl, Sim1636::nitroCount(refM),
                 o.endPhysState, refM.physicsState, o.endStateRem, refM.stateRemainingMs,
                 o.endEx, refM.instantGauge, sc[ord[0]],
                 std::chrono::duration<double>(std::chrono::steady_clock::now() - tS0).count());
          fflush(stdout);
        }
      }

      // Verify elites[0] is CPU-clean through wEnd + lookA before committing!
      int pick = 0;
      KartState sEnd = sStart;
      for (const auto& tk : elites[pick]) sim.stepTick(sEnd, tk.data(), (int)tk.size());
      KartState sLook = sEnd;
      auto recTest = reconcileEdges(sEnd, seedAccs[tgtRefT]);
      for (int k = 0; k < lookA; ++k) {
        std::vector<EdgeEvent> ev; if (k == 0) ev = recTest;
        ev.insert(ev.end(), seed[tgtRefT + k].begin(), seed[tgtRefT + k].end());
        sim.stepTick(sLook, ev.data(), (int)ev.size());
      }
      int nextTailT = tgtRefT;
      if (sLook.hardCrashes == sStart.hardCrashes) {
        float alEnd = sLook.progress - baseTgt.progress;
        float mPerTick = std::max(0.25f, (baseSpd / 3.6f) * 0.008f);
        int addShift = std::clamp((int)std::round(alEnd / mPerTick), 0, 3);
        // Only shift tail index if we genuinely gained a full tick AND stay clean!
        nextTailT = std::clamp(tgtRefT + addShift, 0, (int)seed.size() - 1);
        curShift = nextTailT - wEnd;
        auto rec = reconcileEdges(sEnd, seedAccs[nextTailT]);
        TickVec nextCur(cur.begin(), cur.begin() + wStart);
        nextCur.insert(nextCur.end(), elites[pick].begin(), elites[pick].end());
        for (int k = nextTailT; k < (int)seed.size(); ++k) {
          std::vector<EdgeEvent> ev; if (k == nextTailT) ev = rec;
          ev.insert(ev.end(), seed[k].begin(), seed[k].end());
          nextCur.push_back(std::move(ev));
        }
        cur = std::move(nextCur);
        saveBin(ckptPath, cur);
      } else {
        printf("  [RELAY-GUARD] elites[0] clipped in +%d lookahead -> keeping previous clean cur!\n", lookA);
        fflush(stdout);
      }

      const int BF = std::min(B, 4096);
      std::vector<TickVec> fb; fb.reserve(BF);
      std::vector<int> ft; ft.reserve(BF);
      for (int i = 0; i < BF; ++i) {
        TickVec w = elites[i % elites.size()];
        if (i >= (int)elites.size()) {
          int t = rng.ri(std::max(2, wLen - 80), wLen - 3);
          if (!w[t].empty() && rng.ri(0, 1)) {
            int j = rng.ri(0, (int)w[t].size() - 1); auto ev = w[t][j];
            if (ev.action != 2 && ev.action != 5 && ev.action != 8) { w[t].erase(w[t].begin() + j); w[std::clamp(t + rng.ri(-2, 2), 1, wLen - 2)].push_back(ev); }
          }
        }
        int off = (i % 3) - 1;
        fb.push_back(std::move(w));
        ft.push_back(std::clamp(nextTailT + off, 0, (int)seed.size() - 1));
      }
      auto fOut = runMultiGPU(sStart, wStart, fb, ft, 12000);
      int nCl = 0, bi = -1;
      for (int i = 0; i < BF; ++i) {
        if (fOut[i].exactFinishMs < 1e8f) { nCl++; if (bi < 0 || fOut[i].exactFinishMs < fOut[bi].exactFinishMs) bi = i; }
      }
      printf("  [Relay Closure Check] clean=%d/%d | bestExact=%.3fms (nextTailT=%d, curShift=%+d)\n",
             nCl, BF, bi >= 0 ? fOut[bi].exactFinishMs : 0.0, nextTailT, curShift);
      fflush(stdout);
      if (bi >= 0 && fOut[bi].exactFinishMs < bestFinEx - 0.05) {
        TickVec win(cur.begin(), cur.begin() + wStart);
        win.insert(win.end(), fb[bi].begin(), fb[bi].end());
        KartState sx = initS;
        for (const auto& tk : win) sim.stepTick(sx, tk.data(), (int)tk.size());
        auto recF = reconcileEdges(sx, seedAccs[ft[bi]]);
        float pp = sx.progress;
        for (int k = ft[bi]; k < (int)seed.size() + 60; ++k) {
          std::vector<EdgeEvent> ev; if (k == ft[bi]) ev = recF;
          if (k < (int)seed.size()) ev.insert(ev.end(), seed[k].begin(), seed[k].end());
          pp = sx.progress; sim.stepTick(sx, ev.data(), (int)ev.size()); win.push_back(std::move(ev));
          if (sx.finished) break;
        }
        if (sx.finished && sx.hardCrashes == 0) {
          double ex = sx.finishMs - (std::max(0.f, sx.progress - L2) / std::max(0.01f, sx.progress - pp)) * 8.0;
          if (ex < bestFinEx - 0.05) {
            bestFinEx = ex;
            printf("  🏆🏆🏆 [RELAY-CHAIN NEW RECORD!!] fin=%dms L1=%dms exact=%.3fms (ΔWR00=%+.3fms)!!\n",
                   sx.finishMs, sx.lap1Ms, ex, ex - 90983.611);
            fflush(stdout);
            if (!outPath.empty()) saveJson(outPath, win, ex, sx.finishMs);
          }
        }
      }
    }
    return 0;
  }

  if (leadMode && leadStart >= 0 && leadEnd > leadStart && leadEnd < (int)seed.size()) {
    int wStart = leadStart, wEnd = leadEnd, wLen = wEnd - wStart;
    int gens = (gensOverride > 0) ? gensOverride : 100;
    TickVec srcBin = resumeBin.empty() ? seed : loadBin(resumeBin);
    KartState sStart = initS;
    for (int t = 0; t < wStart && t < (int)srcBin.size(); ++t) sim.stepTick(sStart, srcBin[t].data(), (int)srcBin[t].size());
    const KartState& tgt = seedCk[wEnd];
    int tgtSl = (tgt.speedSlots[0] > 0) + (tgt.speedSlots[1] > 0);
    float tgtSpd = std::sqrt(tgt.vel.x*tgt.vel.x + tgt.vel.y*tgt.vel.y + tgt.vel.z*tgt.vel.z) * 3.6f;
    TickVec baseW;
    for (int t = wStart; t < wEnd; ++t) baseW.push_back(t < (int)srcBin.size() ? srcBin[t] : std::vector<EdgeEvent>{});
    std::vector<TickVec> elites = { baseW };
    std::vector<int> noTail(B, -1);
    Rng rng{ 0x9182736455667788ULL ^ ((uint64_t)wStart << 17) ^ (uint64_t)wEnd };
    auto t0 = std::chrono::steady_clock::now();

    for (int gen = 1; gen <= gens; ++gen) {
      std::vector<TickVec> batch(B);
      {
        int nThr = 16;
        uint64_t rSeed = rng.next();
        std::vector<std::thread> ths;
        for (int ti = 0; ti < nThr; ++ti) {
          int i0 = (B * ti) / nThr, i1 = (B * (ti + 1)) / nThr;
          ths.emplace_back([&, ti, i0, i1]() {
            Rng lr{ rSeed ^ (0x9e3779b97f4a7c15ULL * (uint64_t)(ti + 1)) };
            for (int i = i0; i < i1; ++i) {
              TickVec w = elites[i % elites.size()];
              if (i >= (int)elites.size()) {
                int rMode = lr.ri(0, 12);
                if (rMode == 0 && wLen > 40) {
                  int a = lr.ri(2, std::max(3, wLen - 30));
                  int b2 = std::min(wLen - 3, a + lr.ri(20, std::max(20, std::min(220, wLen - a - 3))));
                  int dt = lr.ri(-6, 6);
                  if (dt != 0) {
                    std::vector<std::pair<int, EdgeEvent>> mv;
                    for (int k = a; k <= b2; ++k) {
                      std::vector<EdgeEvent> keep;
                      for (auto e : w[k]) {
                        if (e.action == 2 || e.action == 5) mv.push_back({k + dt, e});
                        else keep.push_back(e);
                      }
                      w[k] = std::move(keep);
                    }
                    for (auto& pr : mv) {
                      int nt = std::clamp(pr.first, 1, wLen - 2);
                      w[nt].push_back(pr.second);
                    }
                  }
                } else if (rMode == 1 && wLen > 60) {
                  // Macro block-shift ALL actions (0,1,2,4,5) by -10..+10 ticks!
                  int a = lr.ri(2, std::max(3, wLen - 40));
                  int b2 = std::min(wLen - 3, a + lr.ri(30, std::max(30, std::min(300, wLen - a - 3))));
                  int dt = lr.ri(-10, 10);
                  if (dt != 0) {
                    std::vector<std::pair<int, EdgeEvent>> mv;
                    for (int k = a; k <= b2; ++k) {
                      std::vector<EdgeEvent> keep;
                      for (auto e : w[k]) {
                        if (e.action != 8) mv.push_back({k + dt, e});
                        else keep.push_back(e);
                      }
                      w[k] = std::move(keep);
                    }
                    for (auto& pr : mv) {
                      int nt = std::clamp(pr.first, 1, wLen - 2);
                      w[nt].push_back(pr.second);
                    }
                  }
                } else if (rMode == 2 && wLen > 20) {
                  // Macro-topology: insert nitro(5) or double-boost(2:0/2:1) pulse, or shift/delete a nitro(5)
                  int t = lr.ri(2, wLen - 4);
                  int op = lr.ri(0, 3);
                  if (op == 0) { w[t].push_back({5, 1}); w[std::min(wLen - 2, t + 1)].push_back({5, 0}); }
                  else if (op == 1 && allowWAll) { w[t].push_back({2, 0}); w[t].push_back({2, 1}); }
                  else if (op == 2) {
                    // Delete a random action 5 or 4 in a 30-tick neighborhood
                    for (int k = std::max(1, t - 15); k <= std::min(wLen - 2, t + 15); ++k) {
                      bool erased = false;
                      for (auto it = w[k].begin(); it != w[k].end(); ++it) {
                        if (it->action == 5 || it->action == 4) { w[k].erase(it); erased = true; break; }
                      }
                      if (erased) break;
                    }
                  } else {
                    // Insert a longer drift pulse (4:1 .. 4:0)
                    int dur = lr.ri(4, 18);
                    w[t].push_back({4, 1}); w[std::min(wLen - 2, t + dur)].push_back({4, 0});
                  }
                } else if (rMode == 3 && wLen > 70) {
                  // st=2 OVERDRIVE NITRO-DELAY: find a 5:1 inside the window and shift it +8..+55 (or -8..-35) ticks!
                  std::vector<int> nTicks;
                  for (int k = 4; k < wLen - 4; ++k) {
                    for (auto e : w[k]) if (e.action == 5 && e.down == 1) { nTicks.push_back(k); break; }
                  }
                  if (!nTicks.empty()) {
                    int t0n = nTicks[lr.ri(0, (int)nTicks.size() - 1)];
                    int dt = (lr.ri(0, 3) > 0) ? lr.ri(8, 55) : -lr.ri(8, 35);
                    int t1n = std::clamp(t0n + dt, 2, wLen - 3);
                    if (t1n != t0n) {
                      // Move action 5 (and paired 2:0/2:1 at t0n or t0n-1) from t0n -> t1n
                      auto mvAct = [&](int fromT, int toT, bool moveW) {
                        std::vector<EdgeEvent> keep, mv;
                        for (auto e : w[fromT]) {
                          if (e.action == 5 || (moveW && e.action == 2)) mv.push_back(e);
                          else keep.push_back(e);
                        }
                        w[fromT] = std::move(keep);
                        w[toT].insert(w[toT].end(), mv.begin(), mv.end());
                      };
                      mvAct(t0n, t1n, true);
                      if (t0n > 2 && lr.ri(0, 1)) mvAct(t0n - 1, std::clamp(t1n - 1, 1, wLen - 3), true);
                      if (t0n + 1 < wLen - 2) mvAct(t0n + 1, std::clamp(t1n + 1, 2, wLen - 2), false);
                      // Optionally keep st=2 alive by tapping 2:0/2:1 midway if dt > 25
                      if (dt > 25 && allowWAll && lr.ri(0, 1)) {
                        int tm = std::clamp(t0n + lr.ri(2, dt - 4), 2, wLen - 3);
                        w[tm].push_back({2, 0}); w[tm].push_back({2, 1});
                      }
                    }
                  }
                } else if (rMode == 4 && allowWAll && wLen > 160) {
                  // B50-INTERRUPT st=2 OVERDRIVE + RE-IGNITE 5:1 + DUAL-BOOST ARM (htc7/htc8 +16ms mechanic!)
                  // Cancel st=3/10 at t1 with 2:0+2:1 to ignite 500ms st=2 (bf=2.178), re-ignite 5:1 at t1+58..66, arm dual at t2+78..112!
                  int t1 = lr.ri(2, std::max(3, wLen - 150));
                  w[t1].push_back({2, 0}); w[t1].push_back({2, 1});
                  int t2 = std::min(wLen - 3, t1 + lr.ri(58, 66));
                  w[t2].push_back({5, 1}); w[std::min(wLen - 2, t2 + 1)].push_back({5, 0});
                  if (t2 + 112 < wLen - 2) {
                    int t3 = t2 + lr.ri(78, 112);
                    w[t3].push_back({5, 1}); w[std::min(wLen - 2, t3 + 1)].push_back({5, 0});
                  }
                } else {
                  int nM = lr.ri(1, gen < gens / 3 ? 5 : (gen < 2 * gens / 3 ? 2 : 1));
                  int mS = gen < gens / 3 ? 5 : (gen < 2 * gens / 3 ? 2 : 1);
                  for (int m = 0; m < nM; ++m) {
                    int t = lr.ri(2, wLen - 3);
                    if (!w[t].empty() && lr.ri(0, 2) > 0) {
                      int j = lr.ri(0, (int)w[t].size() - 1); auto ev = w[t][j];
                      if (ev.action == 8 && wEnd < 11300) continue;
                      int nt = std::clamp(t + lr.ri(-mS, mS), 1, wLen - 2);
                      if (nt == t) continue;
                      if (ev.action == 2) {
                        std::vector<EdgeEvent> moved, stay;
                        for (auto e : w[t]) { if (e.action == 2) moved.push_back(e); else stay.push_back(e); }
                        bool hasDown = false, hasUp = false;
                        for (auto e : moved) { if (e.down) hasDown = true; else hasUp = true; }
                        if (hasDown && hasUp) { w[t] = std::move(stay); w[nt].insert(w[nt].end(), moved.begin(), moved.end()); }
                      } else {
                        w[t].erase(w[t].begin() + j); w[nt].push_back(ev);
                      }
                    } else {
                      int r = lr.ri(0, allowWAll ? 9 : 7);
                      if (r >= 8 && allowWAll) {
                        w[t].push_back({2, 0}); w[t].push_back({2, 1});
                      } else {
                        uint8_t act = (r < 3) ? 0 : (r < 6 ? 1 : 4);
                        int dur = lr.ri(1, gen < gens / 2 ? 3 : 1);
                        w[t].push_back({act, 1}); w[std::min(wLen - 2, t + dur)].push_back({act, 0});
                      }
                    }
                  }
                }
              }
              batch[i] = std::move(w);
            }
          });
        }
        for (auto& th : ths) th.join();
      }
      auto out = runMultiGPU(sStart, wStart, batch, noTail, wLen);
      std::vector<float> sc(B);
      for (int i = 0; i < B; ++i) {
        const auto& o = out[i];
        if (o.crashTick < 999000) { sc[i] = 1e6f - o.crashProgress; continue; }
        float dx = o.endPos.x - tgt.pos.x, dyP = o.endPos.y - tgt.pos.y, dz = o.endPos.z - tgt.pos.z;
        float al = o.crashProgress - tgt.progress;
        float lt = dx*tgt.right.x   + dyP*tgt.right.y   + dz*tgt.right.z;
        float fdot = o.endFwd.x*tgt.forward.x + o.endFwd.y*tgt.forward.y + o.endFwd.z*tgt.forward.z;
        float dy = std::acos(std::clamp(fdot, -1.f, 1.f)) * 57.2958f;
        float spd = std::sqrt(o.endVel.x*o.endVel.x + o.endVel.y*o.endVel.y + o.endVel.z*o.endVel.z) * 3.6f;
        float dSpd = spd - tgtSpd;
        if (al > 10.f || std::fabs(dyP) > 0.35f) { sc[i] = 1e6f; continue; }
        float dXZ = std::hypot(dx, dz);
        float slPen = 0.f;
        if (allowSlSpend) {
          float curE = o.endSl * 3107.f + (float)o.endStateRem + (o.endGauge / 4300.f) * 3107.f;
          float tgtE = tgtSl * 3107.f + (float)tgt.stateRemainingMs + (tgt.committedGauge / 4300.f) * 3107.f;
          slPen = std::max(0.f, (tgtE - curE) - 1600.f) * 0.45f;
          if (o.endSl == 0 && o.endStateRem < 300 && tgtSl > 0) slPen += 400.f;
        } else {
          slPen = (o.endSl < tgtSl) ? (float)(tgtSl - o.endSl) * 800.f : 0.f;
        }
        float exPen = std::max(0.f, tgt.instantGauge - o.endEx) * 3.0f;
        float stPen = (o.endPhysState == 0 && tgt.physicsState != 0) ? 250.f : 0.f;
        float remPen = (!allowSlSpend && tgt.stateRemainingMs > 200 && o.endStateRem < tgt.stateRemainingMs - 300)
                       ? (float)(tgt.stateRemainingMs - o.endStateRem - 300) * 0.25f : 0.f;
        float ltPen = std::max(0.f, std::fabs(lt) - 0.15f) * 280.f + std::fabs(lt) * 45.f + std::max(0.f, dXZ - 3.0f) * 400.f;
        float dyPen = std::max(0.f, dy - 0.5f) * 90.f + dy * 15.f;
        float gPen  = std::max(0.f, tgt.committedGauge - o.endGauge) * 0.015f;
        sc[i] = (wEnd >= 11340) ? (-al * 500.f - dSpd * 4.f + std::max(0.f, std::fabs(lt) - 2.0f) * 80.f) : (-al * 260.f - dSpd * 8.f + slPen + exPen + stPen + remPen + ltPen + dyPen + gPen);
      }
      std::vector<int> ord(B); for (int i = 0; i < B; ++i) ord[i] = i;
      std::nth_element(ord.begin(), ord.begin() + 32, ord.end(), [&](int a, int b) { return sc[a] < sc[b]; });
      std::sort(ord.begin(), ord.begin() + 32, [&](int a, int b) { return sc[a] < sc[b]; });
      elites.clear(); for (int i = 0; i < 32; ++i) elites.push_back(batch[ord[i]]);
      if (gen % 25 == 0 && gen < gens) { const auto& o0 = out[ord[0]]; float dx0=o0.endPos.x-tgt.pos.x, dy0=o0.endPos.y-tgt.pos.y, dz0=o0.endPos.z-tgt.pos.z; float al0=o0.crashProgress-tgt.progress; printf("  [Gen %3d] al=%+.3fm (%+6.2fms) sc=%.1f | %.1fs\n", gen, al0, al0/std::max(30.0,(double)tgtSpd/3.6)*1000.0, sc[ord[0]], std::chrono::duration<double>(std::chrono::steady_clock::now()-t0).count()); fflush(stdout); }
      if (gen == gens) {
        const auto& o = out[ord[0]];
        float dx = o.endPos.x - tgt.pos.x, dyP = o.endPos.y - tgt.pos.y, dz = o.endPos.z - tgt.pos.z;
        float al = o.crashProgress - tgt.progress;
        float lt = dx*tgt.right.x   + dyP*tgt.right.y   + dz*tgt.right.z;
        float fdot = o.endFwd.x*tgt.forward.x + o.endFwd.y*tgt.forward.y + o.endFwd.z*tgt.forward.z;
        float dy = std::acos(std::clamp(fdot, -1.f, 1.f)) * 57.2958f;
        float spd = std::sqrt(o.endVel.x*o.endVel.x + o.endVel.y*o.endVel.y + o.endVel.z*o.endVel.z) * 3.6f;
        double estMs = (double)al / std::max(30.0, (double)tgtSpd / 3.6) * 1000.0;
        double sec = std::chrono::duration<double>(std::chrono::steady_clock::now() - t0).count();
        printf("LEAD [%5d..%5d] (p=%6.1f..%6.1fm) | al=%+.3fm (%+6.2fms) lt=%+.2fm dSpd=%+5.1f dYaw=%.1fdeg sl=%d(%d) st=%d(%d) rem=%d(%d) ex=%.0f(%.0f) | %.1fs\n",
               wStart, wEnd, sStart.progress, tgt.progress, al, estMs, lt, spd - tgtSpd, dy,
               o.endSl, tgtSl, o.endPhysState, tgt.physicsState, o.endStateRem, tgt.stateRemainingMs, o.endEx, tgt.instantGauge, sec);
        fflush(stdout);
        if (!ckptPath.empty()) {
          int sh = 0;
          int tailStart = std::min((int)seed.size(), wEnd + sh);
          TickVec outBin(srcBin.begin(), srcBin.begin() + wStart);
          outBin.insert(outBin.end(), elites[0].begin(), elites[0].end());
          KartState sx = sStart;
          for (const auto& tk : elites[0]) sim.stepTick(sx, tk.data(), (int)tk.size());
          auto rec = reconcileEdges(sx, seedAccs[std::min(tailStart, (int)seedAccs.size()-1)]);
          for (int k = tailStart; k < (int)seed.size(); ++k) {
            std::vector<EdgeEvent> ev; if (k == tailStart) ev = rec;
            ev.insert(ev.end(), seed[k].begin(), seed[k].end());
            outBin.push_back(std::move(ev));
          }
          saveBin(ckptPath, outBin);
        }
        std::vector<TickVec> fb; std::vector<int> ft;
        for (int dt : {0, 1, 2, 3, -1}) {
          int tj = wEnd + dt;
          if (tj < 0 || tj >= (int)seed.size()) continue;
          for (int e = 0; e < (int)elites.size(); ++e) { fb.push_back(elites[e]); ft.push_back(tj); }
        }
        auto fOut = runMultiGPU(sStart, wStart, fb, ft, 12000);
        int bi = -1, nCl = 0;
        for (int i = 0; i < (int)fb.size(); ++i) {
          if (fOut[i].exactFinishMs < 1e8f) { nCl++; if (bi < 0 || fOut[i].exactFinishMs < fOut[bi].exactFinishMs) bi = i; }
        }
        if (bi >= 0) {
          printf("  >>> DIRECT FINISH!! clean=%d/%zu bestExact=%.3fms (Δseed=%+.3fms) tailT=%d\n",
                 nCl, fb.size(), fOut[bi].exactFinishMs, fOut[bi].exactFinishMs - seedExact, ft[bi]);
          if (fOut[bi].exactFinishMs < seedExact - 0.05 && !outPath.empty()) {
            TickVec win(srcBin.begin(), srcBin.begin() + wStart);
            win.insert(win.end(), fb[bi].begin(), fb[bi].end());
            KartState sx = initS;
            for (const auto& tk : win) sim.stepTick(sx, tk.data(), (int)tk.size());
            auto rec = reconcileEdges(sx, seedAccs[ft[bi]]);
            float pp = sx.progress;
            for (int k = ft[bi]; k < (int)seed.size() + 60; ++k) {
              std::vector<EdgeEvent> ev; if (k == ft[bi]) ev = rec;
              if (k < (int)seed.size()) ev.insert(ev.end(), seed[k].begin(), seed[k].end());
              pp = sx.progress; sim.stepTick(sx, ev.data(), (int)ev.size()); win.push_back(std::move(ev));
              if (sx.finished) {
                double ex = sx.finishMs - (std::max(0.f, sx.progress - L2) / std::max(0.01f, sx.progress - pp)) * 8.0;
                if (sx.hardCrashes == 0) saveJson(outPath, win, ex, sx.finishMs);
                break;
              }
            }
          }
        }
      }
    }
    return 0;
  }

  if (lnsMode) {
    // MODE B: Massive Multi-GPU Full-Race Windowed LNS (B=16,384 full races per wave!)
    if (lnsSecs <= 0) lnsSecs = 120;
    TickVec best = seed;
    double bestEx = seedExact;
    Rng rng{ 0xabcdef1234567893ULL };
    auto t0 = std::chrono::steady_clock::now();
    int round = 0;
    while (std::chrono::duration<double>(std::chrono::steady_clock::now() - t0).count() < lnsSecs) {
      round++;
      // Re-trace checkpoints of current best
      std::vector<KartState> ck(best.size());
      std::vector<AccSnapGPU> acc(best.size());
      {
        KartState s = initS;
        for (size_t t = 0; t < best.size(); ++t) {
          ck[t] = s;
          acc[t] = { (uint8_t)s.leftHeld, (uint8_t)s.rightHeld, (uint8_t)s.rawDriftHeld, s.rawSteer, s.forwardSource, 0,0,0 };
          sim.stepTick(s, best[t].data(), (int)best[t].size());
        }
      }
      // Update GPU seed tail to match current `best`!
      int32_t bN = (int32_t)best.size();
      std::vector<int32_t> bOff(bN), bCnt(bN); std::vector<EdgeEvent> bEv; int32_t bt = 0;
      for (int i = 0; i < bN; ++i) { bOff[i] = bt; bCnt[i] = (int32_t)best[i].size(); bt += bCnt[i]; bEv.insert(bEv.end(), best[i].begin(), best[i].end()); }
      for (int g = 0; g < nGpus; ++g) {
        CUDA_CHECK(cudaSetDevice(g));
        cudaFree(gpus[g].dSOff); cudaFree(gpus[g].dSCnt); cudaFree(gpus[g].dSEv); cudaFree(gpus[g].dSAcc);
        gpus[g].sN = bN;
        CUDA_CHECK(cudaMalloc(&gpus[g].dSOff, bN * 4)); CUDA_CHECK(cudaMemcpy(gpus[g].dSOff, bOff.data(), bN * 4, cudaMemcpyHostToDevice));
        CUDA_CHECK(cudaMalloc(&gpus[g].dSCnt, bN * 4)); CUDA_CHECK(cudaMemcpy(gpus[g].dSCnt, bCnt.data(), bN * 4, cudaMemcpyHostToDevice));
        CUDA_CHECK(cudaMalloc(&gpus[g].dSEv, std::max<size_t>(16, bEv.size() * 2))); CUDA_CHECK(cudaMemcpy(gpus[g].dSEv, bEv.data(), bEv.size() * 2, cudaMemcpyHostToDevice));
        CUDA_CHECK(cudaMalloc(&gpus[g].dSAcc, bN * sizeof(AccSnapGPU))); CUDA_CHECK(cudaMemcpy(gpus[g].dSAcc, acc.data(), bN * sizeof(AccSnapGPU), cudaMemcpyHostToDevice));
      }

      // Pick a macro window [wStart .. wEnd] (length 60..450 ticks!)
      int loBound = std::max(12, lnsMinT);
      int hiBound = std::min(bN - 10, lnsMaxT);
      int wLen = rng.ri(60, std::min(450, std::max(60, hiBound - loBound)));
      int wStart = rng.ri(loBound, std::max(loBound, hiBound - wLen));
      int wEnd = std::min(bN - 1, wStart + wLen);
      wLen = wEnd - wStart;

      TickVec baseW(best.begin() + wStart, best.begin() + wEnd);
      std::vector<TickVec> batch(B);
      std::vector<int> tails(B, wEnd);
      {
        int nThr = 16;
        uint64_t rSeed = rng.next();
        std::vector<std::thread> ths;
        for (int ti = 0; ti < nThr; ++ti) {
          int i0 = (B * ti) / nThr, i1 = (B * (ti + 1)) / nThr;
          ths.emplace_back([&, ti, i0, i1]() {
            Rng lr{ rSeed ^ (0x9e3779b97f4a7c15ULL * (uint64_t)(ti + 1)) };
            for (int i = i0; i < i1; ++i) {
              TickVec w = baseW;
              int nM = lr.ri(1, 6);
              int mS = lr.ri(1, 5);
              int dtTail = (lr.ri(0, 4) == 0) ? lr.ri(-2, 1) : 0;
              tails[i] = std::clamp(wEnd + dtTail, wEnd - 2, bN - 1);
              for (int m = 0; m < nM; ++m) {
                int t = lr.ri(1, wLen - 2);
                int op = lr.ri(0, 10);
                if (op < 5 && !w[t].empty()) {
                  int j = lr.ri(0, (int)w[t].size() - 1); auto ev = w[t][j];
                  int nt = std::clamp(t + lr.ri(-mS, mS), 0, wLen - 1);
                  if (nt != t) {
                    if (ev.action == 2 || ev.action == 8) {
                      std::vector<EdgeEvent> moved, stay;
                      for (auto e : w[t]) { if (e.action == ev.action) moved.push_back(e); else stay.push_back(e); }
                      bool hd = false, hu = false;
                      for (auto e : moved) { if (e.down) hd = true; else hu = true; }
                      if (hd && hu) { w[t] = std::move(stay); w[nt].insert(w[nt].end(), moved.begin(), moved.end()); }
                    } else {
                      w[t].erase(w[t].begin() + j); w[nt].push_back(ev);
                    }
                  }
                } else if (op < 7) {
                  uint8_t act = (uint8_t)lr.ri(0, 1);
                  int dur = lr.ri(1, 3);
                  w[t].push_back({act, 1}); w[std::min(wLen - 1, t + dur)].push_back({act, 0});
                } else if (op == 7) {
                  int bL = lr.ri(8, std::min(50, std::max(8, wLen / 2)));
                  int s0 = lr.ri(2, std::max(2, wLen - bL - 3));
                  int sh = (lr.ri(0, 1) == 0) ? -1 : 1;
                  if (sh < 0) {
                    for (int k = s0; k < s0 + bL; ++k) { w[k - 1].insert(w[k - 1].end(), w[k].begin(), w[k].end()); w[k].clear(); }
                  } else {
                    for (int k = s0 + bL - 1; k >= s0; --k) { w[k + 1].insert(w[k + 1].end(), w[k].begin(), w[k].end()); w[k].clear(); }
                  }
                } else if (op == 8) {
                  w[t].push_back({4, 1}); w[std::min(wLen - 1, t + lr.ri(1, 3))].push_back({4, 0});
                } else if (op == 9) {
                  // Paired W tap (2:0 2:1) injection for short-boost / dual-boost discovery!
                  w[t].push_back({2, 0}); w[t].push_back({2, 1});
                } else {
                  if (!w[t].empty()) { int j = lr.ri(0, (int)w[t].size() - 1); if (w[t][j].action != 5 && w[t][j].action != 8 && w[t][j].action != 2) w[t].erase(w[t].begin() + j); }
                }
              }
              batch[i] = std::move(w);
            }
          });
        }
        for (auto& th : ths) th.join();
      }

      auto out = runMultiGPU(ck[wStart], wStart, batch, tails, 12000);
      int nClean = 0, bi = -1;
      for (int i = 0; i < B; ++i) {
        if (out[i].exactFinishMs < 1e8f) {
          nClean++;
          if (bi < 0 || out[i].exactFinishMs < out[bi].exactFinishMs) bi = i;
        }
      }
      if (bi >= 0 && out[bi].exactFinishMs < bestEx - 0.002) {
        // CPU verify!
        TickVec cand(best.begin(), best.begin() + wStart);
        cand.insert(cand.end(), batch[bi].begin(), batch[bi].end());
        KartState sx = initS;
        for (const auto& tk : cand) sim.stepTick(sx, tk.data(), (int)tk.size());
        auto rec = reconcileEdges(sx, acc[tails[bi]]);
        float pp = sx.progress;
        for (int k = tails[bi]; k < bN + 60; ++k) {
          std::vector<EdgeEvent> ev; if (k == tails[bi]) ev = rec;
          if (k < bN) ev.insert(ev.end(), best[k].begin(), best[k].end());
          pp = sx.progress; sim.stepTick(sx, ev.data(), (int)ev.size()); cand.push_back(std::move(ev));
          if (sx.finished) break;
        }
        if (sx.finished && sx.hardCrashes == 0) {
          double vEx = sx.finishMs - (std::max(0.f, sx.progress - L2) / std::max(0.01f, sx.progress - pp)) * 8.0;
          if (vEx < bestEx - 0.002) {
            bestEx = vEx; best = std::move(cand);
            printf("  🏆 [LNS R%3d | %.1fs | win=%d..%d] NEW BEST!! fin=%dms L1=%dms exact=%.3fms (ΔWR00=%+.3fms) clean=%d/%d\n",
                   round, std::chrono::duration<double>(std::chrono::steady_clock::now() - t0).count(),
                   wStart, wEnd, sx.finishMs, sx.lap1Ms, bestEx, bestEx - 90983.611, nClean, B);
            fflush(stdout);
            saveJson(outPath, best, bestEx, sx.finishMs);
          }
        }
      } else if (round % 10 == 0) {
        printf("  [LNS R%3d | %.1fs | win=%d..%d] clean=%d/%d | bestExact=%.3fms\n",
               round, std::chrono::duration<double>(std::chrono::steady_clock::now() - t0).count(),
               wStart, wEnd, nClean, B, bestEx);
        fflush(stdout);
      }
    }
    return 0;
  }

  // MODE A: Massive Multi-GPU 12D Chained State-Lock (B=16,384/gen!)
  TickVec cur;
  if (!resumeBin.empty()) {
    cur = loadBin(resumeBin);
  } else if (cutStart >= 0 && cutEnd > cutStart + 50) {
    // Generalized sector -gain shave at [cutStart .. cutEnd]!
    int mid = (cutStart + cutEnd) / 2;
    cur.assign(seed.begin(), seed.begin() + cutEnd - gain);
    // Merge events from cut [mid .. mid+gain) into mid without dropping any edges
    cur.clear();
    cur.reserve(seed.size());
    for (int t = 0; t < cutEnd; ++t) {
      if (t >= mid && t < mid + gain) {
        for (auto e : seed[t]) cur.back().push_back(e);
      } else {
        cur.push_back(seed[t]);
      }
    }
    KartState s = initS;
    for (const auto& tk : cur) sim.stepTick(s, tk.data(), (int)tk.size());
    auto rec = reconcileEdges(s, seedAccs[cutEnd]);
    for (int k = cutEnd; k < (int)seed.size(); ++k) {
      std::vector<EdgeEvent> ev; if (k == cutEnd) ev = rec;
      ev.insert(ev.end(), seed[k].begin(), seed[k].end());
      cur.push_back(std::move(ev));
    }
    printf("  [SECTOR CUT MODE] Shaving -%d ticks inside [%d..%d] (cut@%d), chaining to finish!\n", gain, cutStart, cutEnd, mid);
  } else {
    cur.assign(seed.begin(), seed.begin() + 13);
    cur[12].push_back({2, 0}); cur[12].push_back({2, 1});
    for (int t = 13; t < 430 - gain; ++t) cur.push_back(seed[t]);
    std::vector<EdgeEvent> keep;
    for (auto e : cur[186]) if (e.action != 2) keep.push_back(e);
    cur[186] = keep; cur[187].push_back({2, 0}); cur[187].push_back({2, 1});
    keep.clear();
    for (auto e : cur[394]) if (e.action != 2) keep.push_back(e);
    cur[394] = keep;
    int nf = 394 - gain;
    cur[nf].push_back({5, 0}); cur[nf].push_back({2, 0}); cur[nf].push_back({2, 1}); cur[nf].push_back({5, 1});
    KartState s = initS;
    for (const auto& tk : cur) sim.stepTick(s, tk.data(), (int)tk.size());
    auto rec = reconcileEdges(s, seedAccs[430]);
    for (int k = 430; k < (int)seed.size(); ++k) {
      std::vector<EdgeEvent> ev; if (k == 430) ev = rec;
      ev.insert(ev.end(), seed[k].begin(), seed[k].end());
      cur.push_back(std::move(ev));
    }
  }

  // Tight grounded ~220-320 tick links across the entire 2-lap race!
  struct Link { int tStart; int targetT; int gens; bool allowShift5; };
  std::vector<Link> links = {
    {   13,   430, 140, false },
    {  340,   580, 140, false },
    {  460,   740, 140, false },
    {  600,   950, 140, true  },
    {  800,  1250, 140, true  },
    { 1120,  1440, 140, true  },
    { 1320,  1620, 140, true  },
    { 1500,  1760, 160, true  },
    { 1640,  1980, 160, true  },
    { 1840,  2260, 160, true  },
    { 2120,  2600, 160, true  },
    { 2440,  2880, 160, true  },
    { 2740,  3120, 160, true  },
    { 2980,  3400, 160, true  },
    { 3240,  3720, 160, true  },
    { 3560,  4050, 160, true  },
    { 3880,  4400, 160, true  },
    { 4220,  4750, 160, true  },
    { 4600,  5050, 180, true  }, // right BEFORE Lap 1 ramp (grounded!)
    { 4920,  5250, 180, true  }, // right AFTER Jump #1 (grounded!)
    { 5180,  5500, 180, true  },
    { 5380,  5800, 180, true  },
    { 5680,  6100, 160, true  },
    { 5960,  6400, 160, true  },
    { 6260,  6720, 180, true  },
    { 6580,  6940, 180, true  },
    { 6800,  7120, 180, true  },
    { 6980,  7290, 180, true  }, // right BEFORE L2 Jump (grounded!)
    { 7200,  7480, 180, true  },
    { 7380,  7720, 160, true  },
    { 7600,  8000, 160, true  },
    { 7860,  8350, 160, true  },
    { 8200,  8700, 180, true  },
    { 8560,  9050, 180, true  },
    { 8900,  9450, 160, true  },
    { 9300,  9850, 160, true  },
    { 9700, 10250, 160, true  },
    {10100, 10660, 180, true  },
    {10540, 10860, 180, true  },
    {10740, 11100, 180, true  },
  };
  // Override with auto-selected clean grounded non-activeDrift targets (eliminates hidden activeDrift=1 mismatch!)
  links.clear();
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

  Rng rng{ 0x123456789abcdef1ULL ^ ((uint64_t)gain << 16) ^ (uint64_t)startLink };
  for (size_t li = (size_t)startLink; li < links.size() && (int)li < endLink; ++li) {
    auto lk = links[li];
    if (gensOverride > 0) lk.gens = gensOverride;
    int wStart = lk.tStart;
    int wEnd = lk.targetT - gain;
    int wLen = wEnd - wStart;
    int activeLinks = std::max(1, std::min((int)links.size(), endLink) - startLink); float rampDen = std::max(1.0f, (float)activeLinks * 0.85f); float rampU = std::min(1.0f, (float)((int)li - startLink + 1) / rampDen); float effFrac = (gainRamp > -900.f) ? (gainFrac + (gainRamp - gainFrac) * rampU) : gainFrac;
    int tIdx0 = std::min((int)seedCk.size() - 2, lk.targetT + (int)std::floor(effFrac));
    float f = effFrac - std::floor(effFrac);
    KartState tgt = seedCk[tIdx0];
    if (f > 1e-5f && tIdx0 + 1 < (int)seedCk.size()) {
      const KartState& t1 = seedCk[tIdx0 + 1];
      tgt.pos.x += (t1.pos.x - tgt.pos.x) * f;
      tgt.pos.y += (t1.pos.y - tgt.pos.y) * f;
      tgt.pos.z += (t1.pos.z - tgt.pos.z) * f;
      tgt.vel.x += (t1.vel.x - tgt.vel.x) * f;
      tgt.vel.y += (t1.vel.y - tgt.vel.y) * f;
      tgt.vel.z += (t1.vel.z - tgt.vel.z) * f;
      tgt.forward.x += (t1.forward.x - tgt.forward.x) * f;
      tgt.forward.y += (t1.forward.y - tgt.forward.y) * f;
      tgt.forward.z += (t1.forward.z - tgt.forward.z) * f;
      float fl = std::sqrt(tgt.forward.x*tgt.forward.x + tgt.forward.y*tgt.forward.y + tgt.forward.z*tgt.forward.z);
      if (fl > 1e-6f) { tgt.forward.x /= fl; tgt.forward.y /= fl; tgt.forward.z /= fl; }
      tgt.right.x += (t1.right.x - tgt.right.x) * f;
      tgt.right.y += (t1.right.y - tgt.right.y) * f;
      tgt.right.z += (t1.right.z - tgt.right.z) * f;
      float rl = std::sqrt(tgt.right.x*tgt.right.x + tgt.right.y*tgt.right.y + tgt.right.z*tgt.right.z);
      if (rl > 1e-6f) { tgt.right.x /= rl; tgt.right.y /= rl; tgt.right.z /= rl; }
      tgt.progress += (t1.progress - tgt.progress) * f;
      if (tgt.physicsState == t1.physicsState) tgt.stateRemainingMs += (int)std::round((t1.stateRemainingMs - tgt.stateRemainingMs) * f);
      tgt.instantGauge += (t1.instantGauge - tgt.instantGauge) * f;
    }
    int tgtSl = (tgt.speedSlots[0] == 6) + (tgt.speedSlots[1] == 6);
    if (slOffsetUntil > 0 && lk.targetT <= slOffsetUntil && tgtSl > 0) tgtSl -= 1;
    bool relaxRem = (remFreeUntil > 0 && lk.targetT <= remFreeUntil);

    KartState sStart = initS;
    for (int t = 0; t < wStart; ++t) sim.stepTick(sStart, cur[t].data(), (int)cur[t].size());
    auto tL0 = std::chrono::steady_clock::now();
    printf("\n=== LINK %2zu/%zu (eff=%.3f): [%5d..%5d] -> WR00[%5d] (p=%6.1fm dr=%d actDr=%d grd=%d st=%2d rem=%4d sl=%d g=%4.0f) ===\n",
           li + 1, links.size(), effFrac, wStart, wEnd, lk.targetT, tgt.progress, (int)tgt.drifting, (int)tgt.activeDrift,
           (int)tgt.grounded, tgt.physicsState, tgt.stateRemainingMs, tgtSl, tgt.committedGauge);

    TickVec baseW(cur.begin() + wStart, cur.begin() + wEnd);
    std::vector<TickVec> elites = { baseW };
    std::vector<int> noTail(B, -1);
    bool allowW = allowWAll || (li == 0 && allowWLink1);
    int lockNitroAbs = (cutStart >= 0) ? -99999 : (394 - gain);

    for (int gen = 1; gen <= lk.gens; ++gen) {
      std::vector<TickVec> batch(B);
      {
        int nThr = 16;
        uint64_t rSeed = rng.next();
        std::vector<std::thread> ths;
        for (int ti = 0; ti < nThr; ++ti) {
          int i0 = (B * ti) / nThr, i1 = (B * (ti + 1)) / nThr;
          ths.emplace_back([&, ti, i0, i1]() {
            Rng lr{ rSeed ^ (0x9e3779b97f4a7c15ULL * (uint64_t)(ti + 1)) };
            for (int i = i0; i < i1; ++i) {
              TickVec w = elites[i % elites.size()];
              if (i >= (int)elites.size()) {
                int rMode = lr.ri(0, 9);
                if (rMode == 0 && wLen > 45 && gen < (3 * lk.gens) / 4) {
                  // Macro jump: shift a Nitro(5) / W-tap(2) / EX(8) cluster by +/-1..45 ticks
                  int foundT = -1; uint8_t targetAct = 5;
                  for (int tries = 0; tries < 20 && foundT < 0; ++tries) {
                    int pt = lr.ri(2, wLen - 3);
                    for (auto e : w[pt]) {
                      if ((e.action == 5 && lk.allowShift5) || e.action == 2 || e.action == 8) {
                        foundT = pt; targetAct = e.action; break;
                      }
                    }
                  }
                  if (foundT >= 0) {
                    int dt = lr.ri(-45, 45);
                    if (dt != 0) {
                      std::vector<std::pair<int, EdgeEvent>> mv;
                      int c0 = std::max(1, foundT - 1), c1 = std::min(wLen - 2, foundT + 2);
                      for (int k = c0; k <= c1; ++k) {
                        std::vector<EdgeEvent> keep;
                        for (auto e : w[k]) {
                          if (e.action == targetAct) mv.push_back({k + dt, e});
                          else keep.push_back(e);
                        }
                        w[k] = std::move(keep);
                      }
                      for (auto& pr : mv) w[std::clamp(pr.first, 1, wLen - 2)].push_back(pr.second);
                    }
                  }
                } else if (rMode == 1 && elites.size() >= 4 && wLen > 60) {
                  const auto& other = elites[lr.ri(0, (int)elites.size() - 1)];
                  int sp = lr.ri(15, wLen - 15);
                  for (int k = sp; k < wLen; ++k) w[k] = other[k];
                } else {
                int nM = lr.ri(1, gen < lk.gens / 3 ? 6 : (gen < 2 * lk.gens / 3 ? 3 : 1));
                int mS = gen < lk.gens / 3 ? 10 : (gen < 2 * lk.gens / 3 ? 3 : 1);
                for (int m = 0; m < nM; ++m) {
                  int t = lr.ri(2, wLen - 3);
                  if (wStart + t == lockNitroAbs) continue;
                  if (!w[t].empty() && lr.ri(0, 2) > 0) {
                    int j = lr.ri(0, (int)w[t].size() - 1); auto ev = w[t][j];
                    if (ev.action == 5 && !lk.allowShift5) continue;
                    int nt = std::clamp(t + lr.ri(-mS, mS), 1, wLen - 2);
                    if (nt == t || wStart + nt == lockNitroAbs) continue;
                    if (ev.action == 2 || ev.action == 5 || ev.action == 8) {
                      std::vector<EdgeEvent> moved, stay;
                      for (auto e : w[t]) { if (e.action == ev.action) moved.push_back(e); else stay.push_back(e); }
                      w[t] = std::move(stay);
                      w[nt].insert(w[nt].end(), moved.begin(), moved.end());
                    } else {
                      w[t].erase(w[t].begin() + j); w[nt].push_back(ev);
                    }
                  } else {
                    int r = lr.ri(0, allowW ? 9 : 7);
                    if (r == 8 && allowW) {
                      w[t].push_back({2, 0}); w[t].push_back({2, 1});
                    } else if (r >= 9 && allowW && lk.allowShift5) {
                      w[t].push_back({5, 1}); w[std::min(wLen - 2, t + 2)].push_back({5, 0});
                    } else {
                      uint8_t act = (r < 3) ? 0 : (r < 6 ? 1 : 4);
                      int dur = lr.ri(1, gen < lk.gens / 2 ? 3 : 1);
                      w[t].push_back({act, 1}); w[std::min(wLen - 2, t + dur)].push_back({act, 0});
                    }
                  }
                }
                }
              }
              batch[i] = std::move(w);
            }
          });
        }
        for (auto& th : ths) th.join();
      }
      auto out = runMultiGPU(sStart, wStart, batch, noTail, wLen);
      std::vector<float> sc(B);
      for (int i = 0; i < B; ++i) {
        const auto& o = out[i];
        if (o.crashTick < 999000) { sc[i] = 1e6f - o.crashProgress; continue; }
        float dx = o.endPos.x - tgt.pos.x, dyP = o.endPos.y - tgt.pos.y, dz = o.endPos.z - tgt.pos.z;
        float dp = std::sqrt(dx*dx + dyP*dyP + dz*dz);
        float fdot = o.endFwd.x*tgt.forward.x + o.endFwd.y*tgt.forward.y + o.endFwd.z*tgt.forward.z;
        float dy = std::acos(std::clamp(fdot, -1.f, 1.f)) * 57.2958f;
        float dvx = o.endVel.x - tgt.vel.x, dvy = o.endVel.y - tgt.vel.y, dvz = o.endVel.z - tgt.vel.z;
        float dv = std::sqrt(dvx*dvx + dvy*dvy + dvz*dvz) * 3.6f;
        float daw = std::fabs(o.endAngVy - tgt.angVel.y);
        float dg = std::fabs(o.endGauge - tgt.committedGauge) / 50.f;
        float dsl = (float)std::abs(o.endSl - tgtSl) * 150.f;
        float dst = (o.endPhysState != tgt.physicsState) ? 150.f : 0.f;
        float ddr = (o.endDr != (int)tgt.drifting) ? 40.f : 0.f;
        float rawRemDiff = std::fabs((float)(o.endStateRem - tgt.stateRemainingMs)); if (f > 0.05f && f < 0.95f) rawRemDiff = std::max(0.f, rawRemDiff - 8.5f); float drem = relaxRem ? 0.f : rawRemDiff * 25.f;
        float db44 = std::fabs(o.endB44 - tgt.driftLifecycleB44) * 30.f;
        float dex  = exGe ? std::max(0.f, tgt.instantGauge - o.endEx) * 1.5f
                          : std::fabs(o.endEx - tgt.instantGauge) * 1.5f;
        sc[i] = dp * 150.f + dy * 60.f + dv * 30.f + daw * 220.f + dg + dsl + dst + ddr + drem + db44 + dex;
      }
      std::vector<int> ord(B); for (int i = 0; i < B; ++i) ord[i] = i;
      std::nth_element(ord.begin(), ord.begin() + 32, ord.end(), [&](int a, int b) { return sc[a] < sc[b]; });
      std::sort(ord.begin(), ord.begin() + 32, [&](int a, int b) { return sc[a] < sc[b]; });
      elites.clear(); for (int i = 0; i < 32; ++i) elites.push_back(batch[ord[i]]);
      if (gen == 1 || gen == lk.gens) {
        const auto& o = out[ord[0]];
        float dx = o.endPos.x - tgt.pos.x, dyP = o.endPos.y - tgt.pos.y, dz = o.endPos.z - tgt.pos.z;
        float dp = std::sqrt(dx*dx + dyP*dyP + dz*dz);
        float al = dx*tgt.forward.x + dyP*tgt.forward.y + dz*tgt.forward.z;
        float lt = dx*tgt.right.x + dyP*tgt.right.y + dz*tgt.right.z;
        float fdot = o.endFwd.x*tgt.forward.x + o.endFwd.y*tgt.forward.y + o.endFwd.z*tgt.forward.z;
        float dy = std::acos(std::clamp(fdot, -1.f, 1.f)) * 57.2958f;
        float dvx = o.endVel.x - tgt.vel.x, dvy = o.endVel.y - tgt.vel.y, dvz = o.endVel.z - tgt.vel.z;
        float dv = std::sqrt(dvx*dvx + dvy*dvy + dvz*dvz) * 3.6f;
        printf("  [Gen %3d] sc=%7.2f | dPos=%.4fm (al=%+.3f lt=%+.3f) dYaw=%.3fdeg dVel=%.3fkm/h dAw=%.4f dG=%.0f sl=%d(%d) st=%d(%d) rem=%d(%d) ex=%.0f(%.0f) | %.1fs\n",
               gen, sc[ord[0]], dp, al, lt, dy, dv, std::fabs(o.endAngVy - tgt.angVel.y),
               std::fabs(o.endGauge - tgt.committedGauge), o.endSl, tgtSl, o.endPhysState, tgt.physicsState,
               o.endStateRem, tgt.stateRemainingMs, o.endEx, tgt.instantGauge, std::chrono::duration<double>(std::chrono::steady_clock::now() - tL0).count());
        fflush(stdout);
      }
      if (sc[ord[0]] < 4.5f && gen >= 25) break; // Already < 15mm lock!!
    }

    int bestCpuIdx = -1; float bestCpuErr = 1e9f;
    for (int ei = 0; ei < (int)elites.size() && ei < 16; ++ei) {
      KartState sxCheck = sStart;
      for (const auto& tk : elites[ei]) sim.stepTick(sxCheck, tk.data(), (int)tk.size());
      float errM = std::hypot(sxCheck.pos.x - tgt.pos.x, sxCheck.pos.z - tgt.pos.z);
      if (sxCheck.hardCrashes == sStart.hardCrashes && errM < bestCpuErr) {
        bestCpuErr = errM; bestCpuIdx = ei;
        if (errM < 0.05f) break;
      }
    }
    if (bestCpuIdx < 0 || bestCpuErr > 3.5f) {
      printf("  [STOP] Link %zu lock error %.3fm > 3.5m (all %zu elites checked) — keeping previous good ckpt!\n", li + 1, bestCpuErr, elites.size());
      return 1;
    }
    if (bestCpuIdx > 0) printf("  [CPU-PICK] Selected elite[%d] errM=%.4fm (avoided GPU/CPU boundary clip)\n", bestCpuIdx, bestCpuErr);
    TickVec nextCur(cur.begin(), cur.begin() + wStart);
    nextCur.insert(nextCur.end(), elites[bestCpuIdx].begin(), elites[bestCpuIdx].end());
    {
      KartState sx = sStart;
      for (const auto& tk : elites[bestCpuIdx]) sim.stepTick(sx, tk.data(), (int)tk.size());
      auto rec = reconcileEdges(sx, seedAccs[lk.targetT]);
      for (int k = lk.targetT; k < (int)tailSeed.size(); ++k) {
        std::vector<EdgeEvent> ev; if (k == lk.targetT) ev = rec;
        ev.insert(ev.end(), tailSeed[k].begin(), tailSeed[k].end());
        nextCur.push_back(std::move(ev));
      }
    }
    cur = std::move(nextCur);
    saveBin(ckptPath, cur);

    // Massive Multi-GPU Full-Race Closure Check (8,192 full races in ~0.08s!!)
    const int BF = std::min(B, 8192);
    std::vector<TickVec> fBatch; fBatch.reserve(BF);
    std::vector<int> fTails(BF, lk.targetT);
    for (int i = 0; i < BF; ++i) {
      TickVec w = elites[i % elites.size()];
      if (i >= (int)elites.size()) {
        int t = rng.ri(std::max(2, wLen - 100), wLen - 3);
        if (!w[t].empty() && rng.ri(0, 1)) {
          int j = rng.ri(0, (int)w[t].size() - 1); auto ev = w[t][j];
          if (ev.action != 2 && ev.action != 5 && ev.action != 8) {
            int nt = std::clamp(t + rng.ri(-1, 1), 1, wLen - 2);
            if (nt != t) { w[t].erase(w[t].begin() + j); w[nt].push_back(ev); }
          }
        } else {
          uint8_t act = (uint8_t)rng.ri(0, 1);
          w[t].push_back({act, 1}); w[std::min(wLen - 2, t + 1)].push_back({act, 0});
        }
      }
      fBatch.push_back(std::move(w));
    }
    auto fOut = runMultiGPU(sStart, wStart, fBatch, fTails, 12000);
    int nClean = 0, bi = -1; float bestP = 0.f;
    for (int i = 0; i < BF; ++i) {
      if (fOut[i].crashProgress > bestP) bestP = fOut[i].crashProgress;
      if (fOut[i].exactFinishMs < 1e8f) {
        nClean++;
        if (bi < 0 || fOut[i].exactFinishMs < fOut[bi].exactFinishMs) bi = i;
      }
    }
    printf("  [Full-Race Closure Check %d GPUs] clean=%d/%d | maxProg=%.1fm | bestExact=%.3fms\n",
           nGpus, nClean, BF, bestP, bi >= 0 ? fOut[bi].exactFinishMs : 0.0);
    fflush(stdout);
    if (bi >= 0 && fOut[bi].exactFinishMs < (float)recordThreshold) {
      TickVec win(cur.begin(), cur.begin() + wStart);
      win.insert(win.end(), fBatch[bi].begin(), fBatch[bi].end());
      KartState sx = initS;
      for (const auto& tk : win) sim.stepTick(sx, tk.data(), (int)tk.size());
      auto rec = reconcileEdges(sx, seedAccs[lk.targetT]);
      float pp = sx.progress;
      for (int k = lk.targetT; k < (int)tailSeed.size() + 60; ++k) {
        std::vector<EdgeEvent> ev; if (k == lk.targetT) ev = rec;
        if (k < (int)tailSeed.size()) ev.insert(ev.end(), tailSeed[k].begin(), tailSeed[k].end());
        pp = sx.progress; sim.stepTick(sx, ev.data(), (int)ev.size()); win.push_back(std::move(ev));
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
