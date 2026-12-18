// Verify bit-exact parity of sim1636.metal on Apple M1 Pro 16-Core Metal GPU
// and benchmark massive multi-thread throughput (1, 1024, 4096, 16384 GPU threads)!
#import <Foundation/Foundation.h>
#import <Metal/Metal.h>
#include "loader.hpp"
#include <chrono>
#include <cstdio>
#include <cmath>
#include <vector>

struct TrackHeader {
  int32_t nTris;
  int32_t minCX, minCY, gridW, gridH;
  int32_t nRoute;
  float trackLength;
  float pad;
};

struct BenchParams {
  int32_t nThreads;
  int32_t nTicks;
};

int main() {
  @autoreleasepool {
    sim1636::Sim1636 sim;
    sim1636::KartState initS{};
    std::vector<sim1636::RefCheck> checks;
    if (!sim.track.loadGeoBin("experiments/highway/native/village_R01_geo.bin") ||
        !sim1636::loadSceneMeta("experiments/highway/native/scene_meta.bin", sim, initS, checks)) {
      std::fprintf(stderr, "Failed to load track/scene_meta\n");
      return 1;
    }

    sim1636::TickStream wr00;
    if (!wr00.load("experiments/highway/native/wr00_ticks.bin")) {
      std::fprintf(stderr, "Failed to load wr00_ticks.bin\n");
      return 1;
    }

    // 1. CPU reference run
    auto tCpu0 = std::chrono::steady_clock::now();
    sim1636::KartState cpuS = initS;
    for (int t = 0; t < wr00.nTicks; ++t) {
      sim.stepTick(cpuS, wr00.ev.data() + wr00.off[t], wr00.cnt[t]);
      if (cpuS.finished) break;
    }
    double cpuMs = std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - tCpu0).count();
    std::printf("CPU ref: finished=%d finishMs=%d lap1Ms=%d pos=(%.6f,%.6f,%.6f) spd=%.4f hc=%d cr=%u (%.2f ms)\n",
      (int)cpuS.finished, cpuS.finishMs, cpuS.lap1Ms,
      cpuS.pos.x, cpuS.pos.y, cpuS.pos.z, cpuS.cachedDisplaySpeedKmh,
      cpuS.hardCrashes, cpuS.resultCrashCount, cpuMs);

    // 2. Initialize Metal device & library
    id<MTLDevice> dev = MTLCreateSystemDefaultDevice();
    if (!dev) { std::fprintf(stderr, "No Metal device!\n"); return 1; }
    std::printf("Metal GPU: %s (unified=%d maxThreadsPerGroup=%lu)\n",
      dev.name.UTF8String, (int)dev.hasUnifiedMemory, (unsigned long)dev.maxThreadsPerThreadgroup.width);

    NSError* err = nil;
    NSURL* libURL = [NSURL fileURLWithPath:@"experiments/highway/native/sim1636.metallib"];
    id<MTLLibrary> lib = [dev newLibraryWithURL:libURL error:&err];
    if (!lib) { std::fprintf(stderr, "Failed to load metallib: %s\n", err.localizedDescription.UTF8String); return 1; }
    id<MTLFunction> fn = [lib newFunctionWithName:@"bench_replay"];
    if (!fn) { std::fprintf(stderr, "Missing bench_replay\n"); return 1; }
    id<MTLComputePipelineState> pso = [dev newComputePipelineStateWithFunction:fn error:&err];
    if (!pso) { std::fprintf(stderr, "PSO error: %s\n", err.localizedDescription.UTF8String); return 1; }
    std::printf("PSO maxTotalThreadsPerThreadgroup=%lu threadExecutionWidth=%lu sizeof(KartState)=%zu sizeof(Tuning1636)=%zu\n",
      (unsigned long)pso.maxTotalThreadsPerThreadgroup, (unsigned long)pso.threadExecutionWidth,
      sizeof(sim1636::KartState), sizeof(sim1636::Tuning1636));

    id<MTLCommandQueue> queue = [dev newCommandQueue];

    // Upload static track + tuning + WR00 replay in Shared Unified Memory!
    TrackHeader th{};
    th.nTris = (int32_t)sim.track.tris.size();
    th.minCX = sim.track.minCX; th.minCY = sim.track.minCY;
    th.gridW = sim.track.gridW; th.gridH = sim.track.gridH;
    th.nRoute = (int32_t)sim.track.route.size();
    th.trackLength = sim.track.trackLength;

    auto mkBuf = [&](const void* ptr, size_t bytes) {
      return [dev newBufferWithBytes:ptr length:bytes options:MTLResourceStorageModeShared];
    };
    id<MTLBuffer> bTh = mkBuf(&th, sizeof(th));
    id<MTLBuffer> bTun = mkBuf(&sim.tun, sizeof(sim.tun));
    id<MTLBuffer> bTris = mkBuf(sim.track.tris.data(), sim.track.tris.size() * sizeof(sim1636::Triangle));
    id<MTLBuffer> bCellOff = mkBuf(sim.track.cellOffsets.data(), sim.track.cellOffsets.size() * sizeof(int32_t));
    id<MTLBuffer> bCellCnt = mkBuf(sim.track.cellCounts.data(), sim.track.cellCounts.size() * sizeof(int32_t));
    id<MTLBuffer> bFlatTris = mkBuf(sim.track.flatTris.data(), sim.track.flatTris.size() * sizeof(int32_t));
    id<MTLBuffer> bRoute = mkBuf(sim.track.route.data(), sim.track.route.size() * sizeof(sim1636::RoutePt));
    id<MTLBuffer> bInit = mkBuf(&initS, sizeof(initS));
    id<MTLBuffer> bEvOff = mkBuf(wr00.off.data(), wr00.off.size() * sizeof(int32_t));
    id<MTLBuffer> bEvCnt = mkBuf(wr00.cnt.data(), wr00.cnt.size() * sizeof(int32_t));
    id<MTLBuffer> bEvents = mkBuf(wr00.ev.data(), wr00.ev.size() * sizeof(sim1636::EdgeEvent));

    auto runBench = [&](int nThreads, int nTicks) {
      BenchParams bp{ nThreads, nTicks };
      id<MTLBuffer> bBp = mkBuf(&bp, sizeof(bp));
      id<MTLBuffer> bOut = [dev newBufferWithLength:(size_t)nThreads * sizeof(sim1636::KartState) options:MTLResourceStorageModeShared];

      auto t0 = std::chrono::steady_clock::now();
      id<MTLCommandBuffer> cb = [queue commandBuffer];
      id<MTLComputeCommandEncoder> enc = [cb computeCommandEncoder];
      [enc setComputePipelineState:pso];
      [enc setBuffer:bTh offset:0 atIndex:0];
      [enc setBuffer:bTun offset:0 atIndex:1];
      [enc setBuffer:bTris offset:0 atIndex:2];
      [enc setBuffer:bCellOff offset:0 atIndex:3];
      [enc setBuffer:bCellCnt offset:0 atIndex:4];
      [enc setBuffer:bFlatTris offset:0 atIndex:5];
      [enc setBuffer:bRoute offset:0 atIndex:6];
      [enc setBuffer:bInit offset:0 atIndex:7];
      [enc setBuffer:bEvOff offset:0 atIndex:8];
      [enc setBuffer:bEvCnt offset:0 atIndex:9];
      [enc setBuffer:bEvents offset:0 atIndex:10];
      [enc setBuffer:bBp offset:0 atIndex:11];
      [enc setBuffer:bOut offset:0 atIndex:12];
      NSUInteger tgW = std::min<NSUInteger>(64, pso.maxTotalThreadsPerThreadgroup);
      [enc dispatchThreads:MTLSizeMake(nThreads, 1, 1) threadsPerThreadgroup:MTLSizeMake(tgW, 1, 1)];
      [enc endEncoding];
      [cb commit];
      [cb waitUntilCompleted];
      double elapsedMs = std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - t0).count();

      const sim1636::KartState* out = (const sim1636::KartState*)bOut.contents;
      const sim1636::KartState& g = out[0];
      float dx = g.pos.x - cpuS.pos.x, dy = g.pos.y - cpuS.pos.y, dz = g.pos.z - cpuS.pos.z;
      float posErr = std::sqrt(dx*dx + dy*dy + dz*dz);
      double totalTicks = (double)nThreads * (double)nTicks;
      double mTicksPerSec = (totalTicks / (elapsedMs * 1e-3)) / 1e6;
      std::printf("GPU N=%5d ticks=%5d: %7.1f ms -> %6.2f M ticks/s (%6.0f races/s) | fin=%d fMs=%d L1=%d posErr=%.6fm spdErr=%.6f hc=%d cr=%u\n",
        nThreads, nTicks, elapsedMs, mTicksPerSec, (double)nThreads / (elapsedMs * 1e-3),
        (int)g.finished, g.finishMs, g.lap1Ms, posErr, std::fabs(g.cachedDisplaySpeedKmh - cpuS.cachedDisplaySpeedKmh),
        g.hardCrashes, g.resultCrashCount);
    };

    // Binary search exact FIRST byte difference in KartState!
    int lo = 1, hi = wr00.nTicks;
    auto gpuRunAt = [&](int nt, sim1636::KartState& cs, sim1636::KartState& g) -> bool {
      cs = initS;
      for (int t = 0; t < nt; ++t) sim.stepTick(cs, wr00.ev.data() + wr00.off[t], wr00.cnt[t]);
      BenchParams bp{ 1, nt };
      id<MTLBuffer> bBp = mkBuf(&bp, sizeof(bp));
      id<MTLBuffer> bOut = [dev newBufferWithLength:sizeof(sim1636::KartState) options:MTLResourceStorageModeShared];
      id<MTLCommandBuffer> cb = [queue commandBuffer];
      id<MTLComputeCommandEncoder> enc = [cb computeCommandEncoder];
      [enc setComputePipelineState:pso];
      [enc setBuffer:bTh offset:0 atIndex:0]; [enc setBuffer:bTun offset:0 atIndex:1];
      [enc setBuffer:bTris offset:0 atIndex:2]; [enc setBuffer:bCellOff offset:0 atIndex:3];
      [enc setBuffer:bCellCnt offset:0 atIndex:4]; [enc setBuffer:bFlatTris offset:0 atIndex:5];
      [enc setBuffer:bRoute offset:0 atIndex:6]; [enc setBuffer:bInit offset:0 atIndex:7];
      [enc setBuffer:bEvOff offset:0 atIndex:8]; [enc setBuffer:bEvCnt offset:0 atIndex:9];
      [enc setBuffer:bEvents offset:0 atIndex:10]; [enc setBuffer:bBp offset:0 atIndex:11];
      [enc setBuffer:bOut offset:0 atIndex:12];
      [enc dispatchThreads:MTLSizeMake(1, 1, 1) threadsPerThreadgroup:MTLSizeMake(1, 1, 1)];
      [enc endEncoding]; [cb commit]; [cb waitUntilCompleted];
      g = *(const sim1636::KartState*)bOut.contents;
      return std::fabs(g.pos.x-cs.pos.x) > 0.f || std::fabs(g.pos.y-cs.pos.y) > 0.f || std::fabs(g.pos.z-cs.pos.z) > 0.f
          || std::fabs(g.vel.x-cs.vel.x) > 0.f || std::fabs(g.vel.y-cs.vel.y) > 0.f || std::fabs(g.vel.z-cs.vel.z) > 0.f
          || std::fabs(g.angVel.y-cs.angVel.y) > 0.f || g.resultCrashCount != cs.resultCrashCount;
    };
    while (lo < hi) {
      int mid = (lo + hi) / 2;
      sim1636::KartState cs, g;
      if (gpuRunAt(mid, cs, g)) hi = mid;
      else lo = mid + 1;
    }
    sim1636::KartState cs, g;
    gpuRunAt(lo, cs, g);
    std::printf("FIRST DIFF at t=%d:\n", lo);
    std::printf("  pos  CPU=(%.9g,%.9g,%.9g) GPU=(%.9g,%.9g,%.9g)\n", cs.pos.x, cs.pos.y, cs.pos.z, g.pos.x, g.pos.y, g.pos.z);
    std::printf("  vel  CPU=(%.9g,%.9g,%.9g) GPU=(%.9g,%.9g,%.9g)\n", cs.vel.x, cs.vel.y, cs.vel.z, g.vel.x, g.vel.y, g.vel.z);
    std::printf("  angV CPU=(%.9g,%.9g,%.9g) GPU=(%.9g,%.9g,%.9g)\n", cs.angVel.x, cs.angVel.y, cs.angVel.z, g.angVel.x, g.angVel.y, g.angVel.z);
    std::printf("  stAng CPU=%.9g GPU=%.9g rawSt=%d/%d st=%d/%d cr=%u/%u\n", cs.steeringAngle, g.steeringAngle, cs.rawSteer, g.rawSteer, cs.physicsState, g.physicsState, cs.resultCrashCount, g.resultCrashCount);
    for (int nt : { 2938, 3287, 3500, 4000, 5000, 5772, 7000, 8555, 8900, 10000, 11373 }) {
      gpuRunAt(nt, cs, g);
      float e = std::sqrt((g.pos.x-cs.pos.x)*(g.pos.x-cs.pos.x)+(g.pos.y-cs.pos.y)*(g.pos.y-cs.pos.y)+(g.pos.z-cs.pos.z)*(g.pos.z-cs.pos.z));
      std::printf("t=%5d: err=%9.5fm | CPU v=%6.2f lap=%d cr=%u hc=%d | GPU v=%6.2f lap=%d cr=%u hc=%d\n",
        nt, e, cs.cachedDisplaySpeedKmh, cs.lap, cs.resultCrashCount, cs.hardCrashes,
        g.cachedDisplaySpeedKmh, g.lap, g.resultCrashCount, g.hardCrashes);
    }
  }
  return 0;
}
