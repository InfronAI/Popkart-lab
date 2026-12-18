import assert from 'node:assert/strict';
import { validateConfig } from '../../../apps/training-lab/src/config.mjs';
import { createKeyboardDrive } from '../../../apps/training-lab/src/human-drive.mjs';
import { createRecordedEnvironment } from '../../../apps/training-lab/src/recording.mjs';
import { atomicJson, readJson } from '../../../apps/training-lab/src/storage.mjs';
import { drifts, frames, hash, laps, rider } from '../core/i5gs-demonstration.mjs';
import { TimeAttackLifecycle } from '../../../KartSim/client/src/timeattack/lifecycle.ts';
import { routeTimeAttackRaceCommand } from '../../../KartSim/client/src/timeattack/driving-input-bridge.ts';

const output = process.argv[2];
assert.ok(output, 'Usage: audit-i5gs-teacher outputJSON');
const startMs = laps[0].startMs;
const endMs = drifts[0].end + 100;
const target = frames.filter(frame => frame[0] >= startMs && frame[0] <= endMs);
const config = validateConfig({ trackId: 'village_R01', vehicleId: rider.kart, laps: 2, exceedPolicy: true });
const options = { startBoosterWindow: true, inputVersion: 5 };
const horizon = Math.ceil((endMs - startMs + 704) / 16);
const speed = v => 3.6 * Math.hypot(v.x, v.z);

function compare(poses) {
  let index = 0;
  let previous;
  const errors = target.map(([clock,x,z,y,qw,qx,qy,qz,status]) => {
    const ms = clock-startMs;
    while (poses[index+1][0] < ms) index++;
    const a = poses[index], b = poses[index+1];
    const w = (ms-a[0])/(b[0]-a[0]);
    const mix = i => a[i] + (b[i]-a[i])*w;
    const simulated = [mix(1), mix(2), mix(3)];
    const expected = [x,z,y];
    const distance = simulated.map((v,i) => v-expected[i]);
    const refRotation = [qw,qx,qy,qz];
    const dot = (u,v) => u.reduce((sum, value, i) => sum+value*v[i], 0);
    const rotationA = a.slice(4,8), rotationB = b.slice(4,8);
    const hemisphere = dot(rotationA,rotationB) < 0 ? -1 : 1;
    const rotation = rotationA.map((v,i) => v*(1-w)+rotationB[i]*hemisphere*w);
    const agreement = Math.abs(dot(rotation,refRotation))/(Math.hypot(...rotation)*Math.hypot(...refRotation));
    const row = {ms,expected,simulated,xzError:Math.hypot(...distance.slice(0,2)),
      orientationErrorDegrees:2*Math.acos(Math.min(1,agreement))*180/Math.PI,
      expectedDrift:!!(status&128), simulatedDrift:!!((w<.5?a:b)[8]&128)};
    if (previous) {
      const interval = (p,q) => Math.hypot(p[0]-q[0],p[1]-q[1])*3600/(ms-previous.ms);
      row.expectedKph = interval(expected,previous.expected);
      row.simulatedKph = interval(simulated,previous.simulated);
    }
    previous = row;
    return row;
  });
  const rmse = Math.sqrt(errors.reduce((sum,r) => sum+r.xzError**2,0)/errors.length);
  const driftMismatches = errors.filter(r => r.expectedDrift !== r.simulatedDrift).length;
  const speedRmse = Math.sqrt(errors.slice(1).reduce((sum,r) =>
    sum+(r.expectedKph-r.simulatedKph)**2,0)/(errors.length-1));
  const spatial = target.slice(1).map(([clock,x,z]) => {
    const i = poses.findIndex(pose => pose[2] <= z);
    if (i < 1) return { referenceMs:clock-startMs, stationZ:z, reached:false };
    const a = poses[i-1], b = poses[i];
    const f = (z-a[2])/(b[2]-a[2]);
    return { referenceMs:clock-startMs, stationZ:z, reached:true,
      arrivalMs:a[0]+f*(b[0]-a[0]), lateralErrorM:a[1]+f*(b[1]-a[1])-x,
      simulatedKph:Math.hypot(b[1]-a[1],b[2]-a[2])*3600/(b[0]-a[0]) };
  });
  return {rmse,speedRmse,driftMismatches,errors,spatial};
}

function state(drive) {
  const v = drive.env.vehicle;
  return { position:v.body.position, kph:speed(v.body.linearVelocity),
    stock:v.timeAttackSpeedSlots().filter(slot => slot>=0).length };
}

async function native({ keys = Array(horizon).fill(1), startBoosterWindow = true, launchScale = 1 } = {}) {
  const drive = await createKeyboardDrive(config, {...options,startBoosterWindow});
  drive.env.vehicle.tuning.startForwardAccelSpeed *= launchScale;
  for (const key of keys) drive.tick(key);
  return drive;
}

async function launchWindow({isolateForces=false, fitOnset=false} = {}) {
  const launchFrames=target.filter(f=>f[0]<=drifts[0].start);
  const stationary=frames.find(f=>f[0]===startMs-100);
  assert.ok(stationary && (stationary[8]&7)===0);
  const stop=frames.find(f=>f[0]>startMs && (f[8]&7)!==7);
  const samples=launchFrames.slice(1).map((row,i)=>({
    ms:row[0]-startMs, distance:stationary[2]-row[2], previousDistance:stationary[2]-launchFrames[i][2],
    kph:3600*(launchFrames[i][2]-row[2])/(row[0]-launchFrames[i][0])
  }));
  const rmse=errors=>Math.sqrt(errors.reduce((sum,e)=>sum+e*e,0)/errors.length);
  const offsets=Array.from({length:51},(_,i)=>4*i-100);
  const configProfile=(await createKeyboardDrive(config,options)).env;
  const {source}=configProfile.r.bundledVehicleSpecCatalog().lookup(rider.kart,7);
  const tuning=configProfile.vehicle.tuning;
  const profile={source,startBoosterTimeSpeed:tuning.startBoosterTimeSpeed,
    startForwardAccelSpeed:tuning.startForwardAccelSpeed,mass:tuning.mass,
    boostAccelFactor:tuning.boostAccelFactor,transAccelFactor:tuning.transAccelFactor};
  async function measure({name,delay=0,prearm=0,repedal=0,transform=false,magnitude=1,
    airScale=1,roadScale=1,initialKph=0}) {
    const drive=await createKeyboardDrive(config,options), {env}=drive, v=env.vehicle;
    v.tuning.startForwardAccelSpeed*=magnitude;
    v.tuning.airFriction*=airScale;
    v.runtime.dragScale*=roadScale;
    if (initialKph) v.body.linearVelocity.z=-initialKph/3.6;
    if (prearm) {
      v.setRaceMotionLocked(true);
      for (let tick=0;tick<prearm;tick++) drive.tick(1);
      v.setRaceMotionLocked(false);
    }
    const origin=env.elapsed, baseZ=v.body.position.z;
    const rows=[];
    for (let tick=0;tick<=250;tick++) {
      rows.push({ms:env.elapsed-origin,distance:baseZ-v.body.position.z,
        kph:-3.6*v.body.linearVelocity.z,state:v.runtime.physicsState,
        remaining:v.runtime.stateRemainingMs,slot:v.runtime.animationSlot});
      if (rows.at(-1).distance>=samples.at(-1).distance && rows.at(-1).ms>=samples.at(-1).ms+116) break;
      if (transform) v.setAnimationSlot(2);
      drive.tick(tick<delay||(repedal>0&&tick===repedal) ? 0 : 1);
    }
    const at=ms=>{
      if (ms<=0) return 0;
      const index=Math.floor(ms/16), fraction=ms/16-index;
      return rows[index].distance+fraction*(rows[index+1].distance-rows[index].distance);
    };
    const timed=offsets.map(offset=>({offset,
      earlyM:rmse(samples.filter(s=>s.ms<=700).map(s=>at(s.ms+offset)-s.distance)),
      lateM:rmse(samples.filter(s=>s.ms>700).map(s=>at(s.ms+offset)-s.distance))}));
    const fitted=timed.reduce((a,b)=>a.earlyM<=b.earlyM?a:b);
    const arrival=distance=>{
      const index=rows.findIndex(row=>row.distance>=distance);
      if (index<1) return null;
      const a=rows[index-1], b=rows[index], f=(distance-a.distance)/(b.distance-a.distance);
      return a.ms+(b.ms-a.ms)*f;
    };
    // Match the KSV displacement bins when comparing velocities.
    const spatial=samples.map(s=>{
      const arrivalMs=arrival(s.distance), previousMs=arrival(s.previousDistance);
      const simulationKph=arrivalMs===null||previousMs===null ? null
        : 3600*(s.distance-s.previousDistance)/(arrivalMs-previousMs);
      return {ms:s.ms,arrivalMs,simulationKph,referenceKph:s.kph};
    });
    return {name,delay,prearm,repedal,transform,magnitude,rows,fitted,unshifted:timed.find(r=>r.offset===0),spatial,
      ...(isolateForces&&{airScale,roadScale})};
  }
  if (fitOnset) {
    const legacy=readJson(process.argv[4]);
    assert.equal(legacy.referenceHash,hash);
    assert.deepEqual(samples,legacy.samples);
    const baseline=await measure({name:'forward'});
    assert.deepEqual(JSON.parse(JSON.stringify(baseline)),legacy.nativeRows[0]);
    const fitEndMs=700;
    function summarize(result, initialKph) {
      const intervals=result.spatial.slice(1).map((row,i)=>{
        const width=samples[i+1].distance-samples[i+1].previousDistance;
        const durationMs=row.arrivalMs-result.spatial[i].arrivalMs;
        assert.ok(row.simulationKph>0 && durationMs>0);
        return {...row,width,durationMs,durationErrorMs:durationMs-(row.ms-result.spatial[i].ms)};
      });
      const fit=intervals.filter(row=>row.ms<=fitEndMs);
      const holdout=intervals.filter(row=>row.ms>fitEndMs&&row.ms<=1100);
      const shiftMs=fit.reduce((sum,row)=>sum+row.arrivalMs-row.ms,0)/fit.length;
      const timingRmse=rows=>rmse(rows.map(row=>row.arrivalMs-row.ms-shiftMs));
      const intervalRmse=rows=>rmse(rows.map(row=>row.durationErrorMs));
      return {initialKph,magnitude:result.magnitude,shiftMs,fitIntervalRmseMs:intervalRmse(fit),
        holdoutIntervalRmseMs:intervalRmse(holdout),fitTimingRmseMs:timingRmse(fit),
        holdoutTimingRmseMs:timingRmse(holdout),intervals};
    }
    const trials=[summarize(baseline,0)];
    for (const magnitude of [1,1.1,1.2,1.3,1.35,1.4,1.5]) {
      for (let initialKph=0;initialKph<=36;initialKph+=3) {
        if (magnitude===1&&initialKph===0) continue;
        const result=await measure({name:'onset-isolation',magnitude,initialKph});
        assert.ok(Math.abs(result.rows[0].kph-initialKph)<1e-9);
        trials.push(summarize(result,initialKph));
      }
    }
    const best=filter=>trials.filter(filter).toSorted((a,b)=>a.fitIntervalRmseMs-b.fitIntervalRmseMs)[0];
    const results={stock:trials[0],rollOnly:best(row=>row.magnitude===1),
      thrustOnly:best(row=>row.initialKph===0),joint:best(()=>true)};
    const referenceOnset=frames.filter(f=>f[0]>=startMs-400&&f[0]<=startMs+200)
      .map(f=>({ms:f[0]-startMs,distance:stationary[2]-f[2],motion:f[8]&7}));
    atomicJson(output,{referenceHash:hash,profile,startMs,referenceOnset,samples,fitEndMs,
      fitStartMs:200,holdoutEndMs:1100,trials,results});
    return;
  }
  if (isolateForces) {
    const legacy=readJson(process.argv[4]);
    assert.equal(legacy.referenceHash,hash);
    const baseline=await measure({name:'forward'});
    assert.equal(JSON.stringify(baseline.rows),JSON.stringify(legacy.nativeRows[0].rows));
    assert.deepEqual(baseline,await measure({name:'forward'}));
    const trials=[];
    for (const magnitude of [1,1.15,1.25,1.35,1.45]) for (const roadScale of [0,.5,1,1.5]) {
      const airScales=magnitude===1?[0,1]:[1];
      for (const airScale of airScales) trials.push(await measure({name:'force-isolation',magnitude,roadScale,airScale}));
    }
    const choose=rows=>rows.toSorted((a,b)=>a.fitted.earlyM-b.fitted.earlyM)[0];
    const noDrag=trials.find(r=>r.magnitude===1&&r.roadScale===0&&r.airScale===0);
    const bestDragOnly=choose(trials.filter(r=>r.magnitude===1));
    const bestThrustOnly=choose(trials.filter(r=>r.roadScale===1&&r.airScale===1));
    const bestCombined=choose(trials);
    const results=Object.fromEntries(Object.entries({baseline,noDrag,bestDragOnly,bestThrustOnly,bestCombined})
      .map(([name,row])=>[name,{magnitude:row.magnitude,roadScale:row.roadScale,airScale:row.airScale,
        fitted:row.fitted,at300:row.spatial.find(s=>s.ms===300),beforeFirstDrift:row.spatial.at(-1)}]));
    atomicJson(output,{referenceHash:hash,startMs,profile:{...profile,airFriction:tuning.airFriction,
      roadDrag:configProfile.vehicle.runtime.liveDragFactor},samples,baseline,trials,results});
    console.log(results);
    return;
  }
  const nativeRows=[];
  for (let delay=0;delay<=7;delay++) nativeRows.push(await measure({name:'forward',delay}));
  for (let prearm=1;prearm<=6;prearm++) nativeRows.push(await measure({name:'locked',prearm}));
  for (let repedal=1;repedal<=6;repedal++) nativeRows.push(await measure({name:'repedal',repedal}));
  const diagnostics=[await measure({name:'force-transformed-slot',transform:true})];
  for (const magnitude of [1.15,1.25,1.35,1.45,1.5,1.55])
    diagnostics.push(await measure({name:'force-magnitude',magnitude}));
  const motionFlags=frames.filter(f=>f[0]>=stationary[0] && f[0]<=stop[0]).map(f=>[f[0],f[8]&7]);
  const base=nativeRows[0];
  assert.deepEqual(base,await measure({name:'forward'}));
  atomicJson(output,{referenceHash:hash,profile,startMs,stopMs:stop[0],motionFlags,samples,nativeRows,diagnostics});
}

async function auditLaunchClock() {
  const legacy=readJson(process.argv[4]);
  const onsetFit=readJson(process.argv[5]);
  assert.equal(legacy.referenceHash,hash);
  assert.equal(onsetFit.referenceHash,hash);
  assert.deepEqual(onsetFit.samples,legacy.samples);
  const flags=legacy.motionFlags;
  const firstBoost=flags.findIndex(([,flag])=>flag===7);
  const firstOff=flags.findIndex(([,flag],i)=>i>firstBoost&&flag!==7);
  assert.ok(firstBoost>0&&firstOff>firstBoost);
  const startBoundsMs=[flags[firstBoost-1][0]-startMs,flags[firstBoost][0]-startMs];
  const endBoundsMs=[flags[firstOff-1][0]-startMs,flags[firstOff][0]-startMs];
  const {rows,spatial}=legacy.nativeRows[0];
  const nativeEndMs=rows.find(row=>row.ms>0&&row.state!==1).ms;
  const fit=spatial.filter(row=>row.ms>=200&&row.ms<=700);
  const mean=values=>values.reduce((sum,value)=>sum+value,0)/values.length;
  function model(rate, offsetMs=mean(fit.map(row=>row.arrivalMs-rate*row.ms))) {
    const start=-offsetMs/rate;
    const end=(nativeEndMs-offsetMs)/rate;
    const holdout=spatial.filter(row=>row.ms>=800&&row.ms<=1100);
    const matches=(value,bounds)=>value>=bounds[0]&&value<=bounds[1];
    return {rate,offsetMs,startMs:start,endMs:end,
      matchesStart:matches(start,startBoundsMs),matchesEnd:matches(end,endBoundsMs),
      fitTimingRmseMs:Math.sqrt(mean(fit.map(row=>((row.arrivalMs-offsetMs)/rate-row.ms)**2))),
      holdoutTimingRmseMs:Math.sqrt(mean(holdout.map(row=>((row.arrivalMs-offsetMs)/rate-row.ms)**2)))};
  }
  const center=mean(fit.map(row=>row.ms));
  const unconstrainedRate=mean(fit.map(row=>(row.ms-center)*row.arrivalMs))/
    mean(fit.map(row=>(row.ms-center)**2));
  // The native first-off tick is an upper bound on the exact expiry instant.
  const maxRateFromFlags=nativeEndMs/(endBoundsMs[0]-startBoundsMs[1]);
  const minRateFromFlags=nativeEndMs/(endBoundsMs[1]-startBoundsMs[0]);
  const constrainedClock=Array.from({length:1001},(_,i)=>{
    const rate=minRateFromFlags+(maxRateFromFlags-minRateFromFlags)*i/1000;
    const minOffset=Math.max(-rate*startBoundsMs[1],nativeEndMs-rate*endBoundsMs[1]);
    const maxOffset=Math.min(-rate*startBoundsMs[0],nativeEndMs-rate*endBoundsMs[0]);
    const offset=mean(fit.map(row=>row.arrivalMs-rate*row.ms));
    return model(rate,Math.max(minOffset,Math.min(maxOffset,offset)));
  }).reduce((a,b)=>a.fitTimingRmseMs<=b.fitTimingRmseMs?a:b);
  const magnitude=onsetFit.results.thrustOnly.magnitude;
  async function replayEnd(scale) {
    const drive=await createKeyboardDrive(config,options);
    const vehicle=drive.env.vehicle;
    vehicle.tuning.startForwardAccelSpeed*=scale;
    drive.tick(1);
    assert.equal(vehicle.runtime.physicsState,1);
    for (let i=1;i<120&&vehicle.runtime.physicsState===1;i++) drive.tick(1);
    assert.notEqual(vehicle.runtime.physicsState,1);
    return drive.env.elapsed;
  }
  assert.equal(await replayEnd(1),nativeEndMs);
  const forceEndMs=await replayEnd(magnitude);
  const forceOffsetMs=onsetFit.results.thrustOnly.shiftMs;
  atomicJson(output,{referenceHash:hash,startMs,startBoundsMs,endBoundsMs,nativeEndMs,maxRateFromFlags,
    native:model(1),uniformClock:model(unconstrainedRate),constrainedClock,
    thrustOnly:{magnitude,startMs:-forceOffsetMs,endMs:forceEndMs-forceOffsetMs,
      fitTimingRmseMs:onsetFit.results.thrustOnly.fitTimingRmseMs,
      holdoutTimingRmseMs:onsetFit.results.thrustOnly.holdoutTimingRmseMs}});
}

if (process.argv[3]==='launch-drive-phase-probe') {
  const onset=readJson(process.argv[4]);
  assert.equal(onset.referenceHash,hash);
  const factor=onset.results.thrustOnly.magnitude;
  const clocks=[7300,7400,7500,7600,7700,7800,10000,10100,10200,10300];
  const sampleSpeed=(a,b)=>Math.hypot(b[1]-a[1],b[2]-a[2])*1000/(b[0]-a[0]);
  function estimate(clock) {
    const i=frames.findIndex(f=>f[0]===clock);
    const a=frames[i-1],b=frames[i],c=frames[i+1];
    const span=(c[0]-a[0])/1000;
    const [,x,z,y,w,qx,qy,qz]=b;
    const heading=Math.atan2(2*(w*qz-qx*qy),1-2*(qx*qx+qz*qz));
    return {clock,x,y,z,heading,velocity:{x:(c[1]-a[1])/span,z:(c[2]-a[2])/span},
      referenceAcceleration:2*(sampleSpeed(b,c)-sampleSpeed(a,b))/span,state:(b[8]&7)===7?1:3,
      referenceFlags:b[8]};
  }
  async function probe(sample,{launch=1,global=1,slot=0}={}) {
    const sin=Math.sin(sample.heading),cos=Math.cos(sample.heading);
    const drive=await createKeyboardDrive(config,{...options,startBoosterWindow:false,practiceStart:()=>({
      position:{x:sample.x,y:sample.y-.3,z:sample.z},forward:{x:sin,y:0,z:cos},
    })});
    const v=drive.env.vehicle;
    Object.assign(v.body.linearVelocity,sample.velocity);
    v.runtime.physicsState=sample.state;
    v.runtime.stateRemainingMs=1000;
    v.setAnimationSlot(slot);
    v.tuning.startForwardAccelSpeed*=launch;
    v.tuning.boostAccelFactor*=global;
    v.tuning.transAccelFactor*=global;
    const initialKph=speed(v.body.linearVelocity);
    const initialState=v.runtime.physicsState,initialSlot=v.runtime.animationSlot;
    let force=0,steps=0;
    const original=v.applyLongitudinal;
    v.applyLongitudinal=function(...args) {
      const target=args[2];
      const {x,z}=target;
      const velocity=this.body.linearVelocity;
      const directionSpeed=Math.hypot(velocity.x,velocity.z);
      const result=original.apply(this,args);
      if (directionSpeed>0) {
        force+=((target.x-x)*velocity.x+(target.z-z)*velocity.z)/directionSpeed;
        steps++;
      }
      return result;
    };
    drive.tick(1);
    assert.ok(steps>0);
    return {initialKph,state:initialState,slot:initialSlot,
      driveAcceleration:force/steps/v.tuning.mass,
      acceleration:(speed(v.body.linearVelocity)-initialKph)/(3.6*.016),
      grounded:v.wheels.grounded,afterState:v.runtime.physicsState,
      steer:drive.env.previousInput.steer};
  }
  const rows=[];
  for (const clock of clocks) {
    const sample=estimate(clock);
    const stock=await probe(sample);
    const launch=await probe(sample,{launch:factor});
    const global=await probe(sample,{global:factor});
    const transformed=await probe(sample,{slot:2});
    assert.equal(stock.state,stock.afterState);
    assert.equal(launch.state,launch.afterState);
    assert.equal(global.state,global.afterState);
    assert.equal(transformed.state,transformed.afterState);
    assert.equal(transformed.slot,2);
    assert.ok(stock.grounded&&launch.grounded&&global.grounded&&transformed.grounded);
    if (sample.state===3) assert.deepEqual(launch,stock);
    rows.push({sample,stock,launch,global,transformed});
  }
  assert.deepEqual(await probe(rows[0].sample),rows[0].stock);
  function summarize(state) {
    const group=rows.filter(r=>r.sample.state===state);
    const mean=xs=>xs.reduce((a,b)=>a+b,0)/xs.length;
    return {reference:mean(group.map(r=>r.sample.referenceAcceleration)),
      ...Object.fromEntries(['stock','launch','global','transformed']
        .map(name=>[name,mean(group.map(r=>r[name].acceleration))]))};
  }
  const results={launch:summarize(1),ordinaryNitro:summarize(3)};
  atomicJson(output,{referenceHash:hash,factor,rows,results});
  console.log(results);
  process.exit(0);
}

if (process.argv[3]==='launch-assembly') {
  const previous=readJson(process.argv[4]);
  assert.equal(previous.referenceHash,hash);
  const stationary=frames.find(f=>f[0]===startMs-100);
  assert.ok(stationary);
  const legacy=(await createKeyboardDrive(config,{...options,inputVersion:4})).env.vehicle;
  const dimensions=Object.fromEntries(['rawHalfWidth','rawHalfLength'].map(key=>[key,legacy.collisionShape[key]]));
  const wheel=legacy.tuning.wheelPosition;
  const variants={
    native:{},
    noTransform:{inputVersion:3},
    generic:{inputVersion:4},
    genericShape:{dimensions},
    genericWheel:{wheel},
    stationaryHeight:{height:stationary[3]},
    settled:{settle:32},
  };
  const offsets=[0,-.45,-.3,-.15,.15,.3,.45];
  async function measure(offset,{inputVersion=5,dimensions,wheel,height,settle=0}) {
    const drive=await createKeyboardDrive(config,{...options,inputVersion,
      startBoosterWindow:!settle,startOffset:offset});
    const {env}=drive,v=env.vehicle;
    if (dimensions) Object.assign(v.collisionShape,dimensions);
    if (wheel!==undefined) v.tuning.wheelPosition=wheel;
    if (height!==undefined) v.body.position.y=height;
    if (settle) {
      v.setRaceMotionLocked(true);
      for (let i=0;i<settle;i++) drive.tick(0);
      v.setRaceMotionLocked(false);
      v.startRaceBooster();
    }
    const {x,y,z:baseZ}=v.body.position;
    const origin=env.elapsed;
    const rows=[];
    for (let i=0;i<=150;i++) {
      rows.push({ms:env.elapsed-origin,distance:baseZ-v.body.position.z,
        kph:-3.6*v.body.linearVelocity.z,state:v.runtime.physicsState,
        remaining:v.runtime.stateRemainingMs,slot:v.runtime.animationSlot,y:v.body.position.y,
        wheelHits:v.wheels.hit.filter(Boolean).length,normalY:v.wheels.averageNormal.y});
      if (i<150) drive.tick(1);
    }
    const arrival=distance=>{
      const i=rows.findIndex(r=>r.distance>=distance);
      assert.ok(i>0);
      const a=rows[i-1],b=rows[i];
      return a.ms+(distance-a.distance)/(b.distance-a.distance)*16;
    };
    const spatial=previous.samples.map(sample=>{
      const arrivalMs=arrival(sample.distance),priorMs=arrival(sample.previousDistance);
      return {ms:sample.ms,arrivalMs,kph:3600*(sample.distance-sample.previousDistance)/(arrivalMs-priorMs)};
    });
    return {offset,initial:{x,y,z:baseZ},rows,spatial};
  }
  const data={};
  const median=xs=>xs.toSorted((a,b)=>a-b)[Math.floor(xs.length/2)];
  const results={};
  for (const [name,variant] of Object.entries(variants)) {
    const runs=[];
    for (const offset of offsets) runs.push(await measure(offset,variant));
    data[name]=runs.map(({rows,...run})=>({...run,early:rows.filter(r=>r.ms<=192),
      transformMs:rows.find(r=>r.slot===2)?.ms??null}));
    results[name]={at16:median(runs.map(r=>r.rows[1].kph)),
      groundedMs:median(runs.map(r=>r.rows.find(s=>s.wheelHits===4)?.ms??Infinity)),
      at400:median(runs.map(r=>r.spatial.find(s=>s.ms===400).kph)),
      at1200:median(runs.map(r=>r.spatial.at(-1).kph)),
      arrival1200:median(runs.map(r=>r.spatial.at(-1).arrivalMs))};
    if (name==='native') {
      const expected=previous.nativeRows[0].rows;
      const compare=runs[0].rows.slice(0,expected.length).map(({y,wheelHits,normalY,...row})=>row);
      assert.deepEqual(JSON.parse(JSON.stringify(compare)),expected);
      assert.deepEqual(runs[0],await measure(0,variant));
    }
  }
  atomicJson(output,{referenceHash:hash,referenceStart:stationary.slice(0,4),samples:previous.samples,offsets,variants,data,results});
  console.log(results);
  process.exit(0);
}

if (process.argv[3]==='launch-native-input-bridge') {
  const legacy=readJson(process.argv[4]);
  assert.equal(legacy.referenceHash,hash);
  const transitions=[];
  async function measure({ahead=0,keys=[],after=[1],bridge=true}) {
    const drive=await createKeyboardDrive(config,{...options,startBoosterWindow:!bridge});
    const {env}=drive,vehicle=env.vehicle;
    const clock=new TimeAttackLifecycle();
    clock.startAtMs=env.now+ahead*16;
    const origin=clock.startAtMs;
    const command=vehicle.handleDrivingCommand;
    const events=[];
    if (bridge) vehicle.handleDrivingCommand=function(input,snapshot) {
      if (input.kind!=='forward-down'&&input.kind!=='forward-up')
        return command.call(this,input,snapshot);
      const before=this.runtime.physicsState;
      command.call(this,input,snapshot);
      routeTimeAttackRaceCommand({
        host:{getLifecycle:()=>clock,getPhysics:()=>this},
        getDrivingSnapshot:()=>snapshot,resetTacho1InputMode:()=>{},
      },input,env.now,env.now,{});
      events.push({ms:env.now-origin,kind:input.kind,shift:snapshot.rawDriftHeld,
        before,after:this.runtime.physicsState,remaining:this.runtime.stateRemainingMs});
    };
    vehicle.setRaceMotionLocked(ahead>0);
    for (let i=0;i<ahead;i++) drive.tick(keys[i]??0);
    vehicle.setRaceMotionLocked(false);
    const baseZ=vehicle.body.position.z;
    const rows=[];
    for (let i=0;i<=225;i++) {
      rows.push({ms:env.now-origin,distance:baseZ-vehicle.body.position.z,
        kph:-3.6*vehicle.body.linearVelocity.z,state:vehicle.runtime.physicsState,
        remaining:vehicle.runtime.stateRemainingMs,slot:vehicle.runtime.animationSlot});
      if (i<225) drive.tick(after[i]??after.at(-1));
    }
    const spatial=legacy.samples.map(sample=>{
      const i=rows.findIndex(row=>row.distance>=sample.distance);
      assert.ok(i>0);
      const a=rows[i-1],b=rows[i],mix=(sample.distance-a.distance)/(b.distance-a.distance);
      return {ms:sample.ms,arrivalMs:a.ms+16*mix,kph:a.kph+mix*(b.kph-a.kph)};
    });
    const beforeLast=legacy.samples.at(-1).previousDistance;
    const lastSample=spatial.at(-1);
    const i=rows.findIndex(row=>row.distance>=beforeLast);
    assert.ok(i>0);
    const a=rows[i-1],b=rows[i];
    const previousMs=a.ms+16*(beforeLast-a.distance)/(b.distance-a.distance);
    return {events,rows,spatial,lastZoneKph:3600*(legacy.samples.at(-1).distance-beforeLast)/(lastSample.arrivalMs-previousMs)};
  }
  const baseline=await measure({bridge:false});
  const stock=await measure({});
  assert.deepEqual(stock.rows,baseline.rows);
  assert.deepEqual(JSON.parse(JSON.stringify(stock.rows.slice(0,legacy.nativeRows[0].rows.length))),
    legacy.nativeRows[0].rows);
  for (const ahead of [1,3,6,9,16,32,64]) {
    for (const mask of [1,17]) {
      for (const preheldShift of mask===17?[false,true]:[false]) {
        const keys=[...(preheldShift?[16]:[]),...Array(ahead).fill(mask)];
        for (const after of [[1],[0,1],[1,0,1]]) {
          const row=await measure({ahead:keys.length,keys,after});
          transitions.push({ahead,mask,preheldShift,after,...row});
        }
      }
    }
  }
  assert.ok(transitions.some(row=>row.preheldShift&&row.events.some(e=>e.shift&&e.after===18)));
  const samples=legacy.samples.filter(s=>s.ms>=200&&s.ms<=1100);
  const rmse=errors=>Math.sqrt(errors.reduce((sum,e)=>sum+e**2,0)/errors.length);
  function summarize(row) {
    const actual=row.spatial.filter(s=>samples.some(t=>t.ms===s.ms));
    return {initialState:row.rows[0].state,firstRaceBoostMs:row.rows.find(s=>s.state===1)?.ms??null,
      at1200:row.spatial.at(-1),lastZoneKph:row.lastZoneKph,
      intervalRMSE:rmse(actual.slice(1).map((s,i)=>s.arrivalMs-actual[i].arrivalMs-100))};
  }
  const results={stock:summarize(stock),trials:transitions.map(({ahead,mask,preheldShift,after,...row})=>
    ({ahead,mask,preheldShift,after,...summarize(row)}))};
  const selected=results.trials.toSorted((a,b)=>a.intervalRMSE-b.intervalRMSE)[0];
  const matched=transitions.find(x=>x.ahead===selected.ahead&&x.mask===selected.mask
    &&x.preheldShift===selected.preheldShift&&x.after===selected.after);
  const keys=[...(selected.preheldShift?[16]:[]),...Array(selected.ahead).fill(selected.mask)];
  assert.deepEqual(await measure({ahead:keys.length,keys,after:selected.after}),
    {events:matched.events,rows:matched.rows,spatial:matched.spatial,lastZoneKph:matched.lastZoneKph});
  atomicJson(output,{referenceHash:hash,samples:legacy.samples,stock,transitions,results,selected});
  console.log({stock:results.stock,selected});
  process.exit(0);
}

if (process.argv[3]==='launch-clock-rate') {
  await auditLaunchClock();
  process.exit(0);
}

if (['launch-window','launch-force-isolation','launch-onset-fit'].includes(process.argv[3])) {
  await launchWindow({isolateForces:process.argv[3]==='launch-force-isolation',fitOnset:process.argv[3]==='launch-onset-fit'});
  process.exit(0);
}

const controls = {};
for (const startBoosterWindow of [false,true]) {
  const drive = await native({startBoosterWindow});
  controls[startBoosterWindow?'native16Boost':'native16'] = {
    state:state(drive), ...compare(drive.env.poses)};
}
const launch = {};
for (const [name,first,repedal] of [['ctrl',33,false],['ex',65,false],['repress',1,true]]) {
  const keys = Array(horizon).fill(1);
  keys[0] = first;
  if (repedal) keys[2] = 0;
  const drive = await native({keys});
  const recording = drive.snapshot(true);
  launch[name] = {keys,...compare(drive.env.poses),stockEvents:recording.stockEvents,
    exceedAttempts:recording.controls.exceedAttempts};
}
const training = await createRecordedEnvironment(config);
while (training.elapsed < horizon*16) training.step(0);
controls.training64 = { ...compare(training.poses) };

// Fit only the early straight. The later samples test whether the same
// force change explains the remaining acceleration without steering tweaks.
const launchSensitivity = [];
for (let percent=100; percent<=165; percent+=5) {
  const launchScale = percent/100;
  const drive = await native({launchScale});
  const {errors} = compare(drive.env.poses);
  const speedRmse = rows => Math.sqrt(rows.reduce((sum,row) =>
    sum+(row.simulatedKph-row.expectedKph)**2,0)/rows.length);
  const fitError = speedRmse(errors.filter(row => row.ms>=200 && row.ms<=700));
  const validationError = speedRmse(errors.filter(row => row.ms>=800 && row.ms<=1100));
  launchSensitivity.push({launchScale,fitError,validationError,errors});
}

async function fit(quantum, launchScale = 1) {
  const tried = new Map();
  let best;
  // A brief steering correction precedes Shift. Once Shift is released the
  // same steering may continue, or control returns to straight acceleration.
  async function evaluate([turnTick, driftTick, driftHold, steerTail, turnBit]) {
    const keys = Array.from({length:horizon}, (_,tick) => {
      const before = tick >= turnTick && tick < turnTick+Math.max(quantum,Math.round(5/quantum)*quantum);
      const drift = tick >= driftTick && tick < driftTick+driftHold;
      const after = tick >= driftTick+driftHold && tick < driftTick+driftHold+steerTail;
      return 1 | (before || drift || after ? turnBit : 0) | (drift ? 16 : 0);
    });
    const id = keys.join(',');
    if (tried.has(id)) return tried.get(id);
    const drive = await native({keys,launchScale});
    const metrics = compare(drive.env.poses);
    const recording = drive.snapshot(true);
    const score = metrics.rmse + metrics.speedRmse/10 + metrics.driftMismatches*.35;
    const candidate = {score,params:[turnTick,driftTick,driftHold,steerTail,turnBit],keys,
      ...metrics,state:state(drive),driftStarts:recording.controls.driftStarts,
      shortBoostWindow:recording.shortBoostWindow,collisions:recording.result.collisions};
    tried.set(id,candidate);
    if (!best || score < best.score) best = candidate;
    return candidate;
  }
  const round = tick => Math.round(tick/quantum)*quantum;
  for (const turnBit of [4,8]) {
    for (const turnTick of [12,24,36]) {
      for (const driftTick of [64,72,80,88]) {
        for (const driftHold of [4,12,24]) {
          await evaluate([round(turnTick),round(driftTick),round(driftHold),0,turnBit]);
        }
      }
    }
  }
  for (const stride of [4,quantum]) {
    for (const index of [0,1,2,3]) {
      const center = best.params;
      for (const sign of [-1,1]) {
        const next = center.slice();
        next[index] = Math.max(index===2 ? quantum : 0, center[index]+sign*stride);
        await evaluate(next);
      }
    }
  }
  const replay = await native({keys:best.keys,launchScale});
  assert.deepEqual(compare(replay.env.poses), {
    rmse:best.rmse,speedRmse:best.speedRmse,driftMismatches:best.driftMismatches,
    errors:best.errors,spatial:best.spatial,
  });
  return {quantumMs:quantum*16,trials:tried.size,launchScale,...best};
}
for (const quantum of [4,1]) controls[quantum===1?'fittedNative16':'fittedNative64'] = await fit(quantum);
const earlyBest = launchSensitivity.reduce((a,b) => a.fitError < b.fitError ? a : b);
controls.fittedLaunchSensitivity = await fit(1, earlyBest.launchScale);

const fitted = controls.fittedNative16;
const shortWindow = fitted.shortBoostWindow.find(([ms,enabled]) => enabled && ms>1000);
const pedals = [];
if (shortWindow) {
  for (const framesHeld of [1,4]) {
    const keys = fitted.keys.slice();
    const start = Math.ceil(shortWindow[0]/(framesHeld*16))*framesHeld;
    for (let i=start; i<start+framesHeld; i++) keys[i] &= ~1;
    const drive = await native({keys});
    const recording = drive.snapshot(true);
    pedals.push({keys,releaseMs:start*16,holdMs:framesHeld*16,
      shortBoostActivations:recording.shortBoostActivations,...compare(drive.env.poses)});
  }
}
atomicJson(output,{ referenceHash:hash, trackId:config.trackId,vehicleId:config.vehicleId,speed:7,
  startMs,endMs,controls,launch,launchSensitivity,pedals });
for (const [label,result] of Object.entries(controls)) {
  console.log(label, 'position RMSE',result.rmse, 'speed RMSE',result.speedRmse,
    'speed at reference first drift',result.errors.find(r=>r.expectedDrift)?.simulatedKph);
}
