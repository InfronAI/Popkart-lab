/**
 * full_lns1636.cpp — 10-Core C++20 Full-Race Unanchored Island-LNS + Checkpointed Cascade Repair
 * for stock-1636 (Light Knight Xun) on village_R01 (2 laps, 8ms native ticks).
 *
 * THE MISSING LINK:
 *   - Direct full-race exactFinishMs objective (ZERO rigid 6D tether, ZERO heuristic mismatch!).
 *   - 24-elite diverse island population with checkpointed evaluation from `minMutTick`.
 *   - Multi-scale joint mutations (2..12 coordinated edges: single shifts, dipoles, quadrupoles,
 *     macro drift shifts/length/delete, paired press/release shifts, {2:1} short-boost upgrades,
 *     nitro/EX timing shifts, local ±1t time warps, and elite crossover!).
 *   - BREAKTHROUGH MECHANISM: When a mutated trajectory crashes downstream at `crashT`, BEFORE
 *     discarding it, we check if it was AHEAD of baseline at `crashT - 40` (`leadMs > +0.5ms`)!
 *     If YES, we immediately invoke ultra-fast checkpointed cascade repair (~0.2ms/trial at
 *     `crashT - 130`) to clear 1..8 downstream grazes and land a CLEAN FULL-RACE BREAKTHROUGH!
 */
#include "loader.hpp"
#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <string>
#include <thread>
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

static inline double computeExactFinishMs(const KartState& s, float prevP, float L2) {
  float dp = std::max(0.01f, s.progress - prevP);
  float over = std::max(0.f, s.progress - L2);
  return static_cast<double>(s.finishMs) - (over / dp) * 8.0;
}

struct XorShift64 {
  uint64_t x;
  explicit XorShift64(uint64_t s) : x(s ? s : 88172645463325252ULL) {}
  inline uint64_t next() { x ^= x << 13; x ^= x >> 7; x ^= x << 17; return x; }
  inline double u01() { return (next() >> 11) * (1.0 / 9007199254740992.0); }
  inline int randint(int n) { return n > 0 ? (int)(next() % (uint64_t)n) : 0; }
};

struct Elite {
  TickVec ticks;
  std::vector<KartState> pre; // pre[t] for instant checkpoint start!
  std::vector<float> stations;
  std::vector<int> actTicks;
  std::vector<std::pair<int, int>> drifts;
  double exactMs = 1e9;
  int finishMs = 0;
  int lap1Ms = 0;
  int usedTicks = 0;
  int cr = 0;
  std::string desc;

  void build(const Sim1636& sim, const KartState& init, float L2, bool savePre = true) {
    if (savePre) { pre.clear(); pre.reserve(ticks.size() + 8); }
    stations.clear(); stations.reserve(ticks.size() + 8);
    KartState s = init;
    float prevP = s.progress;
    exactMs = 1e9; finishMs = 0; lap1Ms = 0; usedTicks = (int)ticks.size();
    for (int t = 0; t < (int)ticks.size() + 30; ++t) {
      if (savePre) pre.push_back(s);
      stations.push_back(s.progress);
      const EdgeEvent* ptr = (t < (int)ticks.size() && !ticks[t].empty()) ? ticks[t].data() : nullptr;
      int cnt = (t < (int)ticks.size()) ? (int)ticks[t].size() : 0;
      sim.stepTick(s, ptr, cnt);
      if (s.hardCrashes > 0) { exactMs = 1e9; return; }
      if (s.finished) {
        exactMs = computeExactFinishMs(s, prevP, L2);
        finishMs = s.finishMs;
        lap1Ms = s.lap1Ms;
        usedTicks = t + 1;
        cr = s.chargerGrazes;
        if (usedTicks < (int)ticks.size()) ticks.resize(usedTicks);
        break;
      }
      prevP = s.progress;
    }
    actTicks.clear(); drifts.clear();
    int openD = -1;
    for (int t = 1; t + 1 < (int)ticks.size(); ++t) {
      if (!ticks[t].empty()) actTicks.push_back(t);
      for (const auto& e : ticks[t]) {
        if (e.action == 4) {
          if (e.down && openD < 0) openD = t;
          else if (!e.down && openD >= 0) { drifts.push_back({ openD, t }); openD = -1; }
        }
      }
    }
  }

  double refTimeAtS(float targetS) const {
    auto it = std::lower_bound(stations.begin(), stations.end(), targetS);
    int idx = (int)(it - stations.begin());
    if (idx <= 0) return 0.0;
    if (idx >= (int)stations.size()) idx = (int)stations.size() - 1;
    float s0 = stations[idx - 1], s1 = stations[idx];
    float f = (s1 > s0 + 1e-4f) ? std::clamp((targetS - s0) / (s1 - s0), 0.f, 1.f) : 0.f;
    return ((idx - 1) + f) * 8.0;
  }
};

struct RollOut {
  bool clean = false;
  double exactMs = 1e9;
  int finishMs = 0;
  int crashTick = -1;
  float maxS = 0.f;
  float leadBeforeCrashMs = -1e9f; // positive = AHEAD of reference clock 40 ticks before crash!
  int usedTicks = 0;
};

static RollOut evalFromCkpt(
    const Sim1636& sim, const KartState& ckpt, int startT,
    const TickVec& ticks, const Elite& refForClock, float L2, int maxTicks = 12000) {
  KartState s = ckpt;
  int hc0 = ckpt.hardCrashes;
  float prevP = s.progress, maxS = prevP;
  int n = (int)ticks.size();
  int lim = std::min(n + 30, startT + maxTicks);

  // Ring buffer of last 48 (elapsedMs, progress) so we know lead 40 ticks before any crash!
  float histS[64]; double histMs[64];
  int hHead = 0, hCount = 0;

  for (int t = startT; t < lim; ++t) {
    histS[hHead & 63] = s.progress;
    histMs[hHead & 63] = (double)s.elapsedMs;
    hHead++; hCount++;
    const EdgeEvent* ptr = (t < n && !ticks[t].empty()) ? ticks[t].data() : nullptr;
    int cnt = (t < n) ? (int)ticks[t].size() : 0;
    sim.stepTick(s, ptr, cnt);
    if (s.progress > maxS) maxS = s.progress;
    if (s.hardCrashes > hc0) {
      int back = std::min(hCount - 1, 40);
      int idx = (hHead - 1 - back) & 63;
      double refT = refForClock.refTimeAtS(histS[idx]);
      float lead = (float)(refT - histMs[idx]);
      return { false, 1e9, 0, t, maxS, lead, t + 1 };
    }
    if (s.finished) {
      return { true, computeExactFinishMs(s, prevP, L2), s.finishMs, -1, L2, 0.f, t + 1 };
    }
    prevP = s.progress;
  }
  return { false, 1e9, 0, lim, maxS, -1e9f, lim };
}

// Ultra-fast checkpointed cascade wall-dodge repair!
// Checkpoints at `crashT - 135`, so each trial simulates only ~220 ticks (~0.2ms)!
static bool repairFasterCandidate(
    const Sim1636& sim, const KartState& mutCkpt, int mutStartT,
    TickVec& ticks, const Elite& refForClock, float L2,
    XorShift64& rng, double& outExact, int& outFinMs, int& outUsed, int maxTrials = 700) {
  auto ev = evalFromCkpt(sim, mutCkpt, mutStartT, ticks, refForClock, L2);
  if (ev.clean) { outExact = ev.exactMs; outFinMs = ev.finishMs; outUsed = ev.usedTicks; return true; }
  if (ev.leadBeforeCrashMs < 0.25f) return false; // Not actually faster before crash!

  int nRepairs = 0;
  int budget = maxTrials;
  while (budget > 0 && nRepairs < 10) {
    int crashT = ev.crashTick;
    float curMaxS = ev.maxS;
    int lo = std::max(mutStartT, crashT - 135);
    int hi = std::min((int)ticks.size() - 2, crashT + 4);
    if (hi <= lo + 2) break;

    // Roll once from mutStartT to `lo` to build local checkpoint `loSt`!
    KartState loSt = mutCkpt;
    for (int t = mutStartT; t < lo; ++t) {
      const EdgeEvent* p = (t < (int)ticks.size() && !ticks[t].empty()) ? ticks[t].data() : nullptr;
      sim.stepTick(loSt, p, t < (int)ticks.size() ? (int)ticks[t].size() : 0);
    }
    if (loSt.hardCrashes > mutCkpt.hardCrashes) break;

    std::vector<int> act;
    for (int t = lo; t <= hi; ++t) if (!ticks[t].empty()) act.push_back(t);

    bool advanced = false;
    int sub = std::min(budget, 140);
    for (int tr = 0; tr < sub; ++tr) {
      budget--;
      TickVec cand = ticks;
      int nOps = (tr < 40) ? 1 : (1 + rng.randint(3));
      for (int o = 0; o < nOps; ++o) {
        if (!act.empty() && rng.u01() < 0.65) {
          int t = act[rng.randint((int)act.size())];
          if (!cand[t].empty()) {
            int ei = rng.randint((int)cand[t].size());
            int d = rng.randint(9) - 4; if (d == 0) d = rng.u01() < 0.5 ? -1 : 1;
            int nt = std::clamp(t + d, lo, hi);
            if (nt != t) { EdgeEvent e = cand[t][ei]; cand[t].erase(cand[t].begin() + ei); cand[nt].push_back(e); }
          }
        } else {
          int t = lo + rng.randint(std::max(1, hi - lo - 4));
          uint8_t a = rng.u01() < 0.5 ? 0 : 1;
          int dur = 1 + rng.randint(4);
          cand[t].push_back({ a, 1 });
          cand[std::min(hi, t + dur)].push_back({ a, 0 });
        }
      }
      // Fast 260-tick filter from `lo`!
      auto rFast = evalFromCkpt(sim, loSt, lo, cand, refForClock, L2, (crashT - lo) + 220);
      if (rFast.clean) {
        ticks = std::move(cand);
        outExact = rFast.exactMs; outFinMs = rFast.finishMs; outUsed = rFast.usedTicks;
        return true;
      }
      if (rFast.maxS > curMaxS + 15.f) {
        auto rFull = evalFromCkpt(sim, loSt, lo, cand, refForClock, L2);
        if (rFull.clean) {
          ticks = std::move(cand);
          outExact = rFull.exactMs; outFinMs = rFull.finishMs; outUsed = rFull.usedTicks;
          return true;
        }
        // Only keep advancing if it is STILL ahead of reference clock!
        if (rFull.maxS > curMaxS + 15.f && rFull.leadBeforeCrashMs > -1.0f) {
          ticks = std::move(cand);
          ev = rFull;
          advanced = true;
          nRepairs++;
          break;
        }
      }
    }
    if (!advanced) break;
  }
  return false;
}

static bool mutateFull(
    const Elite& par, int mutLo, int mutHi, XorShift64& rng,
    int intensity, TickVec& out, int& minTouched, std::string& desc) {
  out = par.ticks;
  int len = (int)out.size();
  int lo = std::max(1, mutLo);
  int hi = std::min(len - 2, mutHi);
  if (hi <= lo + 8 || par.actTicks.empty()) return false;

  std::vector<int> validAct;
  validAct.reserve(par.actTicks.size());
  for (int t : par.actTicks) if (t >= lo && t <= hi) validAct.push_back(t);
  if (validAct.empty()) return false;

  int anchor = validAct[rng.randint((int)validAct.size())];
  int span = (rng.u01() < 0.5) ? 90 : 260;
  int fLo = std::max(lo, anchor - span), fHi = std::min(hi, anchor + span);
  std::vector<int> loc;
  for (int t : validAct) if (t >= fLo && t <= fHi) loc.push_back(t);
  const auto& pool = loc.empty() ? validAct : loc;

  minTouched = hi;
  desc.clear();
  auto touch = [&](int t) { if (t < minTouched) minTouched = t; };

  int nOps = 1 + rng.randint(std::max(1, intensity));
  for (int op = 0; op < nOps; ++op) {
    double r = rng.u01();
    if (r < 0.24) {
      // Single-edge shift ±1..±5
      int t = pool[rng.randint((int)pool.size())];
      if (!out[t].empty()) {
        int ei = rng.randint((int)out[t].size());
        int d = rng.randint(11) - 5; if (d == 0) d = rng.u01() < 0.5 ? -1 : 1;
        int nt = std::clamp(t + d, lo, hi);
        if (nt != t) {
          EdgeEvent e = out[t][ei]; out[t].erase(out[t].begin() + ei); out[nt].push_back(e);
          touch(std::min(t, nt)); desc += "sh";
        }
      }
    } else if (r < 0.44 && pool.size() >= 2) {
      // Heading-balanced dipole or coupled pair
      int tA = pool[rng.randint((int)pool.size())];
      int tB = pool[rng.randint((int)pool.size())];
      if (tA != tB && !out[tA].empty() && !out[tB].empty()) {
        int iA = rng.randint((int)out[tA].size()), iB = rng.randint((int)out[tB].size());
        int d = (rng.u01() < 0.5 ? -1 : 1) * (1 + rng.randint(3));
        int sign = rng.u01() < 0.65 ? -1 : 1;
        int ntA = std::clamp(tA + d, lo, hi), ntB = std::clamp(tB + sign * d, lo, hi);
        if (ntA != tA && ntB != tB && ntA != tB && ntB != tA) {
          EdgeEvent eA = out[tA][iA], eB = out[tB][iB];
          out[tA].erase(out[tA].begin() + iA); out[ntA].push_back(eA);
          out[tB].erase(out[tB].begin() + iB); out[ntB].push_back(eB);
          touch(std::min({ tA, tB, ntA, ntB })); desc += "dip";
        }
      }
    } else if (r < 0.62 && !par.drifts.empty()) {
      // Macro drift block shift / length change / grip-delete
      std::vector<std::pair<int, int>> locDr;
      for (const auto& dr : par.drifts) if (dr.first >= fLo && dr.second <= fHi) locDr.push_back(dr);
      const auto& dPool = locDr.empty() ? par.drifts : locDr;
      auto [d0, d1] = dPool[rng.randint((int)dPool.size())];
      if (d0 >= lo && d1 <= hi && d0 < d1) {
        double k = rng.u01();
        if (k < 0.45) {
          int sh = (rng.u01() < 0.5 ? -1 : 1) * (1 + rng.randint(8));
          int sa = std::max(lo, d0 - 2), sb = std::min(hi, d1 + 2);
          if (sa + sh >= lo && sb + sh <= hi) {
            TickVec cp(out.begin() + sa, out.begin() + sb + 1);
            for (int t = sa; t <= sb; ++t) out[t].clear();
            for (int t = sa; t <= sb; ++t) out[t + sh].insert(out[t + sh].end(), cp[t - sa].begin(), cp[t - sa].end());
            touch(std::min(sa, sa + sh)); desc += "Dsh";
          }
        } else if (k < 0.80) {
          int delta = (rng.u01() < 0.5 ? -1 : 1) * (1 + rng.randint(6));
          int nd1 = std::clamp(d1 + delta, d0 + 1, hi);
          if (nd1 != d1) {
            for (auto it = out[d1].begin(); it != out[d1].end(); ++it) {
              if (it->action == 4 && !it->down) { out[d1].erase(it); out[nd1].push_back({ 4, 0 }); touch(std::min(d1, nd1)); desc += "Dlen"; break; }
            }
          }
        } else {
          int i0 = -1, i1 = -1;
          for (int i = 0; i < (int)out[d0].size(); ++i) if (out[d0][i].action == 4 && out[d0][i].down) { i0 = i; break; }
          for (int i = 0; i < (int)out[d1].size(); ++i) if (out[d1][i].action == 4 && !out[d1][i].down) { i1 = i; break; }
          if (i0 >= 0 && i1 >= 0) {
            out[d0].erase(out[d0].begin() + i0); out[d1].erase(out[d1].begin() + i1);
            touch(d0); desc += "Ddel";
          }
        }
      }
    } else if (r < 0.78) {
      // Paired press/release shift (L, R, or Drift)
      int t1 = pool[rng.randint((int)pool.size())];
      if (!out[t1].empty()) {
        int ei = rng.randint((int)out[t1].size());
        EdgeEvent e1 = out[t1][ei];
        if ((e1.action == 0 || e1.action == 1 || e1.action == 4) && e1.down) {
          int t2 = -1;
          for (int k = t1 + 1; k <= std::min(hi, t1 + 100); ++k) {
            for (const auto& x : out[k]) if (x.action == e1.action && !x.down) { t2 = k; break; }
            if (t2 >= 0) break;
          }
          if (t2 > t1) {
            int d1 = rng.randint(9) - 4;
            int d2 = rng.u01() < 0.6 ? d1 : (rng.randint(9) - 4);
            int nt1 = t1 + d1, nt2 = t2 + d2;
            if ((d1 || d2) && nt1 >= lo && nt2 <= hi && nt1 < nt2) {
              out[t1].erase(out[t1].begin() + ei);
              for (auto it = out[t2].begin(); it != out[t2].end(); ++it) if (it->action == e1.action && !it->down) { out[t2].erase(it); break; }
              out[nt1].push_back({ e1.action, 1 });
              out[nt2].push_back({ e1.action, 0 });
              touch(std::min(t1, nt1)); desc += "pr";
            }
          }
        }
      }
    } else if (r < 0.90) {
      // Quadrupole lane shift OR {2:1} W-tap OR micro-tap
      double k = rng.u01();
      if (k < 0.30) {
        int t = std::clamp(fLo + rng.randint(std::max(1, fHi - fLo)), lo, hi - 2);
        out[t].push_back({ 2, 1 });
        touch(t); desc += "w21";
      } else if (k < 0.65 && fHi - fLo > 48) {
        int t0 = fLo + rng.randint(fHi - fLo - 44);
        int sep = 6 + rng.randint(30);
        int dur = 1 + rng.randint(3);
        if (t0 + sep + dur <= hi) {
          uint8_t a1 = rng.u01() < 0.5 ? 0 : 1, a2 = 1 - a1;
          out[t0].push_back({ a1, 1 }); out[t0 + dur].push_back({ a1, 0 });
          out[t0 + sep].push_back({ a2, 1 }); out[t0 + sep + dur].push_back({ a2, 0 });
          touch(t0); desc += "quad";
        }
      } else {
        int t = std::clamp(fLo + rng.randint(std::max(1, fHi - fLo)), lo, std::max(lo, hi - 5));
        uint8_t a = rng.u01() < 0.45 ? 0 : (rng.u01() < 0.9 ? 1 : 4);
        int dur = 1 + rng.randint(4);
        out[t].push_back({ a, 1 });
        out[std::min(hi, t + dur)].push_back({ a, 0 });
        touch(t); desc += "tap";
      }
    } else {
      // Shift nitro (5) or EX (8) anywhere in focus window, OR local ±1t warp!
      std::vector<int> sp;
      for (int t : pool) for (const auto& e : out[t]) if (e.action == 5 || e.action == 8) { sp.push_back(t); break; }
      if (!sp.empty() && rng.u01() < 0.6) {
        int t = sp[rng.randint((int)sp.size())];
        uint8_t act = 5;
        for (const auto& e : out[t]) if (e.action == 8) { act = 8; break; }
        int d = (rng.u01() < 0.5 ? -1 : 1) * (1 + rng.randint(act == 8 ? 24 : 12));
        int nt = std::clamp(t + d, lo, hi);
        if (nt != t) {
          std::vector<EdgeEvent> keep, mv;
          for (const auto& e : out[t]) (e.action == act ? mv : keep).push_back(e);
          out[t] = std::move(keep);
          out[nt].insert(out[nt].end(), mv.begin(), mv.end());
          touch(std::min(t, nt)); desc += (act == 8 ? "EX" : "NIT");
        }
      } else if (fHi - fLo > 10 && hi + 1 < (int)out.size()) {
        int wt = std::clamp(fLo + rng.randint(std::max(1, fHi - fLo - 4)), lo, std::max(lo, hi - 3));
        if (wt + 1 < hi) {
          if (rng.u01() < 0.55) {
            if (!out[wt + 1].empty()) out[wt].insert(out[wt].end(), out[wt + 1].begin(), out[wt + 1].end());
            out.erase(out.begin() + wt + 1);
            out.insert(out.begin() + hi, std::vector<EdgeEvent>{});
            touch(wt); desc += "w-";
          } else {
            out.insert(out.begin() + wt, std::vector<EdgeEvent>{});
            out.erase(out.begin() + hi + 1);
            touch(wt); desc += "w+";
          }
        }
      }
    }
  }
  return !desc.empty() && minTouched < hi;
}

int main(int argc, char** argv) {
  std::string seedBin = "experiments/highway/native/out_coord1.trajectory.json.bin";
  std::string outPath = "experiments/highway/native/out_lns1.trajectory.json";
  int mutLo = 1;
  int mutHi = 11370;
  double budgetSecs = 180.0;
  int nThreads = std::max(1, (int)std::thread::hardware_concurrency());

  for (int i = 1; i < argc; ++i) {
    std::string a = argv[i];
    if (a == "--seed-bin" && i + 1 < argc) seedBin = argv[++i];
    else if (a == "--out" && i + 1 < argc) outPath = argv[++i];
    else if (a == "--start-tick" && i + 1 < argc) mutLo = std::stoi(argv[++i]);
    else if (a == "--end-tick" && i + 1 < argc) mutHi = std::stoi(argv[++i]);
    else if (a == "--secs" && i + 1 < argc) budgetSecs = std::stod(argv[++i]);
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
  Elite e0;
  e0.ticks = streamToVec(ts0);
  e0.desc = "seed";
  e0.build(sim, init, L2, true);
  double initMs = e0.exactMs;
  double bestMs = e0.exactMs;
  std::vector<Elite> elites;
  elites.push_back(std::move(e0));

  std::printf("=== C++20 full_lns1636 | seed=%.3fms (fin=%d, L1=%d, cr=%d) | mut=[%d..%d] | %.0fs on %d cores ===\n",
    bestMs, elites[0].finishMs, elites[0].lap1Ms, elites[0].cr,
    mutLo, std::min(mutHi, (int)elites[0].ticks.size() - 2), budgetSecs, nThreads);
  std::fflush(stdout);

  auto t0 = std::chrono::steady_clock::now();
  auto elapsed = [&]() { return std::chrono::duration<double>(std::chrono::steady_clock::now() - t0).count(); };

  uint64_t totalEvals = 0, totalClean = 0, totalRepAttempt = 0, totalRepSaved = 0;
  int round = 0, wins = 0, stag = 0;
  double lastPrint = 0.0;

  while (elapsed() < budgetSecs) {
    round++;
    int intensity = std::min(8, 2 + (stag / 4) + (round % 3));
    const int perTh = 40;

    std::vector<std::vector<Elite>> tKept(nThreads);
    std::vector<uint64_t> tEv(nThreads, 0), tCl(nThreads, 0), tRA(nThreads, 0), tRS(nThreads, 0);
    std::vector<std::thread> ths;

    for (int ti = 0; ti < nThreads; ++ti) {
      ths.emplace_back([&, ti]() {
        XorShift64 rng((uint64_t)round * 1000003ULL + (uint64_t)ti * 2654435761ULL + 97ULL);
        auto& kept = tKept[ti];
        for (int k = 0; k < perTh; ++k) {
          tEv[ti]++;
          int pIdx = (elites.size() <= 1 || rng.u01() < 0.65) ? rng.randint(std::min(3, (int)elites.size())) : rng.randint((int)elites.size());
          const auto& par = elites[pIdx];
          TickVec cand;
          int minT = 1;
          std::string desc;
          if (!mutateFull(par, mutLo, mutHi, rng, intensity, cand, minT, desc)) continue;
          int ckT = std::max(0, std::min(minT, (int)par.pre.size() - 1));
          const KartState& ckpt = par.pre[ckT];
          auto r = evalFromCkpt(sim, ckpt, ckT, cand, elites[0], L2);
          if (r.clean) {
            tCl[ti]++;
            if (r.exactMs < bestMs + 4.0) {
              Elite ne;
              ne.ticks.assign(cand.begin(), cand.begin() + std::min((int)cand.size(), r.usedTicks));
              ne.exactMs = r.exactMs; ne.finishMs = r.finishMs; ne.desc = desc;
              kept.push_back(std::move(ne));
            }
          } else if (r.leadBeforeCrashMs >= 0.4f && r.crashTick > ckT + 20) {
            // FASTER BEFORE CRASH -> INVOKE CHECKPOINTED CASCADE REPAIR!
            tRA[ti]++;
            double repEx = 1e9; int repFin = 0, repUsed = 0;
            if (repairFasterCandidate(sim, ckpt, ckT, cand, elites[0], L2, rng, repEx, repFin, repUsed, 500)) {
              tRS[ti]++;
              tCl[ti]++;
              if (repEx < bestMs + 4.0) {
                Elite ne;
                ne.ticks.assign(cand.begin(), cand.begin() + std::min((int)cand.size(), repUsed));
                ne.exactMs = repEx; ne.finishMs = repFin; ne.desc = desc + "+REP";
                kept.push_back(std::move(ne));
              }
            }
          }
        }
      });
    }
    for (auto& th : ths) th.join();

    bool imp = false;
    std::vector<Elite> newOnes;
    for (int ti = 0; ti < nThreads; ++ti) {
      totalEvals += tEv[ti]; totalClean += tCl[ti];
      totalRepAttempt += tRA[ti]; totalRepSaved += tRS[ti];
      for (auto& c : tKept[ti]) {
        if (c.exactMs < bestMs - 0.004) {
          c.build(sim, init, L2, true);
          if (c.exactMs < bestMs - 0.004) {
            bestMs = c.exactMs;
            imp = true;
            wins++;
            std::printf("  [%.1fs] 🏆 #%d: exact=%.3fms (fin=%d, L1=%d, Δseed=%+.3fms, ΔWR00=%+.3fms) | %s\n",
              elapsed(), wins, c.exactMs, c.finishMs, c.lap1Ms, c.exactMs - initMs, c.exactMs - 90983.610, c.desc.c_str());
            std::fflush(stdout);
            saveTicksJson(outPath.c_str(), c.ticks, c.exactMs, c.finishMs);
            newOnes.push_back(std::move(c));
          }
        } else if (newOnes.size() < 8) {
          c.build(sim, init, L2, true);
          if (c.exactMs < bestMs + 4.0) newOnes.push_back(std::move(c));
        }
      }
    }

    if (!newOnes.empty()) {
      for (auto& e : newOnes) elites.push_back(std::move(e));
      std::sort(elites.begin(), elites.end(), [](const Elite& a, const Elite& b) { return a.exactMs < b.exactMs; });
      std::vector<Elite> dedup;
      std::unordered_set<int64_t> seenB;
      for (auto& e : elites) {
        int64_t bk = (int64_t)std::llround(e.exactMs * 50.0);
        if (seenB.count(bk) && dedup.size() >= 3) continue;
        seenB.insert(bk);
        dedup.push_back(std::move(e));
        if (dedup.size() >= 18) break;
      }
      elites = std::move(dedup);
    }
    stag = imp ? 0 : stag + 1;

    double nowS = elapsed();
    if (nowS - lastPrint >= 15.0) {
      lastPrint = nowS;
      std::printf("  [%.0fs] evals=%llu (%.0f/s) clean=%llu repTry=%llu repSaved=%llu wins=%d best=%.3fms (ΔWR00=%+.3fms)\n",
        nowS, (unsigned long long)totalEvals, totalEvals / std::max(0.1, nowS),
        (unsigned long long)totalClean, (unsigned long long)totalRepAttempt, (unsigned long long)totalRepSaved,
        wins, bestMs, bestMs - 90983.610);
      std::fflush(stdout);
    }
  }

  double el = elapsed();
  std::printf("\n=== full_lns1636 DONE in %.1fs | %llu evals (%.0f/s) | clean=%llu | repSaved=%llu/%llu | %d wins | %.3fms -> %.3fms (ΔWR00=%+.3fms) ===\n",
    el, (unsigned long long)totalEvals, totalEvals / std::max(0.1, el),
    (unsigned long long)totalClean, (unsigned long long)totalRepSaved, (unsigned long long)totalRepAttempt,
    wins, initMs, bestMs, bestMs - 90983.610);
  return 0;
}
