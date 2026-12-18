#include "loader.hpp"
#include <chrono>
#include <thread>

using namespace sim1636;

int main() {
  Sim1636 sim;
  KartState init;
  std::vector<RefCheck> checks;
  TickStream wr00;

  if (!sim.track.loadGeoBin("experiments/highway/native/village_R01_geo.bin") ||
      !loadSceneMeta("experiments/highway/native/scene_meta.bin", sim, init, checks) ||
      !wr00.load("experiments/highway/native/wr00_ticks.bin")) {
    std::fprintf(stderr, "Failed to load native scene files!\n");
    return 1;
  }

  std::printf("Loaded village_R01 (%zu tris, %zu routePts), WR00 (%d ticks), %zu ref checks\n",
    sim.track.tris.size(), sim.track.route.size(), wr00.nTicks, checks.size());

  // 1. Bit-exact parity verification against official Node.js KartSim WR00!
  KartState s = init;
  size_t ci = 0;
  float maxPosErr = 0.f, maxVelErr = 0.f;
  for (int t = 0; t < wr00.nTicks; ++t) {
    sim.stepTick(s, wr00.cnt[t] ? &wr00.ev[wr00.off[t]] : nullptr, wr00.cnt[t]);
    if (ci < checks.size() && checks[ci].tick == t) {
      const auto& c = checks[ci++];
      float dp = std::sqrt((s.pos.x - c.px)*(s.pos.x - c.px) + (s.pos.y - c.py)*(s.pos.y - c.py) + (s.pos.z - c.pz)*(s.pos.z - c.pz));
      float dv = std::sqrt((s.vel.x - c.vx)*(s.vel.x - c.vx) + (s.vel.y - c.vy)*(s.vel.y - c.vy) + (s.vel.z - c.vz)*(s.vel.z - c.vz));
      maxPosErr = std::max(maxPosErr, dp);
      maxVelErr = std::max(maxVelErr, dv);
      std::printf("  t=%5d | posErr=%.6fm velErr=%.6f | st=%d(%d) anim=%d(%d) sl=%d(%d) ex=%.1f(%.1f) 1sub=%d(%d) cr=%u(%d) hc=%d(%d) fin=%d(%d)\n",
        t, dp, dv, s.physicsState, c.st, s.animState, c.animSlot, Sim1636::nitroCount(s), c.sl,
        s.instantGauge, c.ex, s.oneSubstepDrift ? 1 : 0, c.oneSub, s.resultCrashCount, c.crashes, s.hardCrashes, c.hc, s.finished ? 1 : 0, c.finished);
    }
  }
  std::printf("\n==> MAX PARITY ERROR OVER ALL %d TICKS: posErr=%.6fm, velErr=%.6f m/s, finishMs=%d, lap1Ms=%d\n",
    wr00.nTicks, maxPosErr, maxVelErr, s.finishMs, s.lap1Ms);

  // Verify WR01, WR02, WR03, WR10 exact finishMs too!
  const char* wrFiles[4] = {
    "experiments/highway/native/wr01_ticks.bin",
    "experiments/highway/native/wr02_ticks.bin",
    "experiments/highway/native/wr03_ticks.bin",
    "experiments/highway/native/wr10_ticks.bin",
  };
  const int expectedMs[4] = { 91296, 91328, 91408, 91552 };
  for (int wi = 0; wi < 4; ++wi) {
    TickStream ts; ts.load(wrFiles[wi]);
    KartState st = init;
    for (int t = 0; t < ts.nTicks; ++t) {
      sim.stepTick(st, ts.cnt[t] ? &ts.ev[ts.off[t]] : nullptr, ts.cnt[t]);
      if (st.finished) break;
    }
    std::printf("  Verify %s: finishMs=%d (expected %d) lap1Ms=%d hc=%d cr=%u\n",
      wrFiles[wi], st.finishMs, expectedMs[wi], st.lap1Ms, st.hardCrashes, st.resultCrashCount);
  }

  // 2. Benchmark 1-core & 10-core full-race throughput!
  auto t0 = std::chrono::steady_clock::now();
  const int N1 = 20;
  float sink = 0.f;
  for (int r = 0; r < N1; ++r) {
    KartState st = init;
    for (int t = 0; t < wr00.nTicks; ++t) sim.stepTick(st, wr00.cnt[t] ? &wr00.ev[wr00.off[t]] : nullptr, wr00.cnt[t]);
    sink += st.pos.x;
  }
  double dt1 = std::chrono::duration<double>(std::chrono::steady_clock::now() - t0).count();
  std::printf("1-core speed: %.2f ms / full race (%.0f ticks/sec, %.1f full races/sec) [sink=%.1f]\n",
    (dt1 / N1) * 1000.0, (wr00.nTicks * N1) / dt1, N1 / dt1, sink);

  int nThreads = std::thread::hardware_concurrency();
  auto t1 = std::chrono::steady_clock::now();
  const int perT = 20;
  std::vector<std::thread> ths;
  for (int ti = 0; ti < nThreads; ++ti) {
    ths.emplace_back([&]() {
      float ls = 0.f;
      for (int r = 0; r < perT; ++r) {
        KartState st = init;
        for (int t = 0; t < wr00.nTicks; ++t) sim.stepTick(st, wr00.cnt[t] ? &wr00.ev[wr00.off[t]] : nullptr, wr00.cnt[t]);
        ls += st.pos.x;
      }
      if (ls == 123456789.f) std::printf("x");
    });
  }
  for (auto& th : ths) th.join();
  double dtN = std::chrono::duration<double>(std::chrono::steady_clock::now() - t1).count();
  std::printf("%d-core speed: %.1f full races/sec (%.2f MILLION ticks/sec!!)\n",
    nThreads, (nThreads * perT) / dtN, (nThreads * perT * (double)wr00.nTicks) / dtN / 1e6);
  return 0;
}
