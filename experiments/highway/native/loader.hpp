#pragma once
#include "sim1636.hpp"
#include <cstdio>
#include <vector>

namespace sim1636 {

struct RefCheck {
  int32_t tick, st, animSlot, sl, exOn, dr, oneSub, crashes, hc, lap, finished;
  float s, px, py, pz, vx, vy, vz, fx, fy, fz, g, ex, b50, b44;
};

struct TickStream {
  int32_t nTicks = 0;
  std::vector<int32_t> off, cnt;
  std::vector<EdgeEvent> ev;

  bool load(const char* path) {
    FILE* fp = std::fopen(path, "rb");
    if (!fp) return false;
    int32_t hdr[2];
    if (std::fread(hdr, 4, 2, fp) != 2) { std::fclose(fp); return false; }
    nTicks = hdr[0];
    int32_t total = hdr[1];
    off.resize(nTicks); cnt.resize(nTicks); ev.resize(total);
    bool ok = std::fread(off.data(), 4, nTicks, fp) == (size_t)nTicks
      && std::fread(cnt.data(), 4, nTicks, fp) == (size_t)nTicks
      && std::fread(ev.data(), 2, total, fp) == (size_t)total;
    std::fclose(fp);
    return ok;
  }
};

inline bool loadSceneMeta(const char* path, Sim1636& sim, KartState& init, std::vector<RefCheck>& checks) {
  FILE* fp = std::fopen(path, "rb");
  if (!fp) return false;
  auto rdF = [&](float& v) { std::fread(&v, 4, 1, fp); };
  auto rdI = [&](int32_t& v) { std::fread(&v, 4, 1, fp); };

  std::memset(&init, 0, sizeof(init));
  rdF(sim.track.trackLength);
  int32_t nowMs, gnd, cw, aSlot, sl0, sl1;
  rdI(nowMs); rdI(gnd); rdI(cw); rdI(aSlot); rdI(sl0); rdI(sl1);
  init.nowMs = static_cast<uint32_t>(nowMs);
  init.grounded = gnd != 0;
  init.contactWorking = cw != 0;
  init.animState = aSlot;
  init.speedSlots[0] = sl0; init.speedSlots[1] = sl1;
  init.lap = 0; init.routeIdx = 0;

  rdF(init.pos.x); rdF(init.pos.y); rdF(init.pos.z);
  rdF(init.vel.x); rdF(init.vel.y); rdF(init.vel.z);
  rdF(init.angVel.x); rdF(init.angVel.y); rdF(init.angVel.z);
  rdF(init.right.x); rdF(init.right.y); rdF(init.right.z);
  rdF(init.forward.x); rdF(init.forward.y); rdF(init.forward.z);
  rdF(init.up.x); rdF(init.up.y); rdF(init.up.z);
  for (int i = 0; i < 4; ++i) rdF(init.wheelComp[i]);
  for (int i = 0; i < 4; ++i) rdF(init.wheelCompDelta[i]);
  rdF(init.wheelAvgNormal.x); rdF(init.wheelAvgNormal.y); rdF(init.wheelAvgNormal.z);
  for (int i = 0; i < 4; ++i) { int32_t h; rdI(h); init.wheelHit[i] = h != 0; init.wheelNormals[i] = init.wheelAvgNormal; }

  auto& tu = sim.tun;
  rdF(tu.gravity.x); rdF(tu.gravity.y); rdF(tu.gravity.z);
  rdF(tu.suspSpring); rdF(tu.suspPosDamp); rdF(tu.suspNegDamp);
  rdF(tu.massGravityForce); rdF(tu.chargerDurationScale);
  rdF(tu.rawHeight); rdF(tu.rawHalfWidth); rdF(tu.rawHalfLength); rdF(tu.scaleX); rdF(tu.scaleY);

  int32_t chEn, vAuto, vTT, vDual;
  rdI(chEn); rdI(vAuto); rdI(vTT); rdI(vDual);
  tu.chargerEnabled = chEn != 0;
  tu.isTransformAutoCharge = vAuto != 0;
  tu.animTransformTime = static_cast<uint32_t>(vTT);
  tu.animDualUse = vDual != 0;
  for (int i = 0; i < 7; ++i) rdI(tu.animClipMax[i]);
  rdF(tu.animAutoChargeLowSpeed);

  rdF(tu.mass); rdF(tu.forwardAccel); rdF(tu.backwardAccel); rdF(tu.startForwardAccelSpeed); rdF(tu.driftEscapeForce);
  rdF(tu.dragFactor); rdF(tu.airFriction); rdF(tu.boostAccelFactor); rdF(tu.transAccelFactor); rdF(tu.driftBoostMulAccelFactor);
  rdF(tu.dualMulAccelFactor); rdF(tu.instAccelFactor); rdF(tu.instAccelGaugeLength); rdF(tu.instAccelGaugeMinUsable);
  rdF(tu.autoChargeLowSpeed); rdF(tu.chargeInstAccelGaugeByGrip); rdF(tu.chargeInstAccelGaugeByBoost);
  rdF(tu.chargeInstAccelGaugeByBoostAdded); rdF(tu.instAccelGaugeMinVelLoss); rdF(tu.instAccelGaugeMinVelBound);
  rdF(tu.chargeInstAccelGaugeByWall); rdF(tu.chargeInstAccelGaugeByWallAdded); rdF(tu.wallCollGaugeMaxVelLoss);
  rdF(tu.wallCollGaugeMinVelLoss); rdF(tu.wallCollGaugeMinVelBound); rdF(tu.dualBoosterTickMin); rdF(tu.dualBoosterTickMax);
  rdF(tu.dualTransLowSpeed); rdF(tu.driftMaxGauge); rdF(tu.driftGaugeFactor); rdF(tu.driftGaguePreservePercent);
  rdF(tu.chargeBoostBySpeed); rdF(tu.chargeBoostBySpeedAdded); rdF(tu.cornerDrawFactor); rdF(tu.driftSlipFactor);
  rdF(tu.driftTrigFactor); rdF(tu.driftTrigTime); rdF(tu.driftLeanFactor); rdF(tu.steerLeanFactor); rdF(tu.frontGripFactor);
  rdF(tu.rearGripFactor); rdF(tu.maxSteerDeg); rdF(tu.steerConstraint); rdF(tu.gripBrake); rdF(tu.slipBrake); rdF(tu.wheelPosition);
  rdF(tu.chargerSystemUseTime);

  int32_t useT, iCool, wCool, dualEn, drRst, chCnt;
  rdI(tu.startBoosterTimeSpeed); rdI(useT); rdI(iCool); rdI(wCool);
  rdI(tu.normalBoosterTime); rdI(tu.teamBoosterTime); rdI(dualEn); rdI(tu.driftBoostTick); rdI(drRst); rdI(chCnt);
  tu.useTransformBooster = useT != 0;
  tu.instAccelGaugeCooldownTime = static_cast<uint32_t>(iCool);
  tu.wallCollGaugeCooldownTime = static_cast<uint32_t>(wCool);
  tu.dualBoosterEnabled = dualEn != 0;
  tu.driftGaugeReset = drRst != 0;
  tu.chargerSystemBoosterUseCount = static_cast<uint32_t>(chCnt);

  int32_t nRoute = 0; rdI(nRoute);
  std::vector<RoutePt> rawRoute(nRoute);
  for (int i = 0; i < nRoute; ++i) {
    auto& rp = rawRoute[i];
    rdF(rp.s); rdF(rp.x); rdF(rp.y); rdF(rp.z); rdF(rp.fx); rdF(rp.fz);
  }
  // Deduplicate zero-length vertices and rebuild exact monotonic cumulative arc-length `s`
  // (scaled to sim.track.trackLength so progress spans [0, 2 * trackLength] smoothly).
  sim.track.route.clear();
  for (int i = 0; i < nRoute; ++i) {
    if (!sim.track.route.empty()) {
      const auto& prev = sim.track.route.back();
      float d = std::hypot(rawRoute[i].x - prev.x, rawRoute[i].z - prev.z);
      if (d < 0.05f) continue;
    }
    sim.track.route.push_back(rawRoute[i]);
  }
  // Drop closing duplicate if last vertex coincides with first
  while (sim.track.route.size() > 2) {
    const auto& a = sim.track.route.front();
    const auto& b = sim.track.route.back();
    if (std::hypot(b.x - a.x, b.z - a.z) < 0.05f) sim.track.route.pop_back();
    else break;
  }
  if (sim.track.route.size() >= 2) {
    double cum = 0.0;
    sim.track.route[0].s = 0.f;
    for (size_t i = 1; i < sim.track.route.size(); ++i) {
      const auto& p = sim.track.route[i - 1];
      const auto& c = sim.track.route[i];
      cum += std::hypot((double)c.x - p.x, (double)c.z - p.z);
      sim.track.route[i].s = static_cast<float>(cum);
    }
    const auto& last = sim.track.route.back();
    const auto& first = sim.track.route.front();
    double totalLen = cum + std::hypot((double)first.x - last.x, (double)first.z - last.z);
    if (totalLen > 1.0 && sim.track.trackLength > 1.0f) {
      double scale = static_cast<double>(sim.track.trackLength) / totalLen;
      for (auto& rp : sim.track.route) rp.s = static_cast<float>(rp.s * scale);
    }
  }

  int32_t nChk = 0; rdI(nChk);
  checks.resize(nChk);
  for (int i = 0; i < nChk; ++i) {
    auto& c = checks[i];
    rdI(c.tick); rdI(c.st); rdI(c.animSlot); rdI(c.sl); rdI(c.exOn); rdI(c.dr);
    rdI(c.oneSub); rdI(c.crashes); rdI(c.hc); rdI(c.lap); rdI(c.finished);
    rdF(c.s); rdF(c.px); rdF(c.py); rdF(c.pz); rdF(c.vx); rdF(c.vy); rdF(c.vz);
    rdF(c.fx); rdF(c.fy); rdF(c.fz); rdF(c.g); rdF(c.ex); rdF(c.b50); rdF(c.b44);
  }
  std::fclose(fp);
  return true;
}

} // namespace sim1636
