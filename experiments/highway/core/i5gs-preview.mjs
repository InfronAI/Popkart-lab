import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {Policy,assertCompatible} from '../../../apps/training-lab/src/policy.mjs';
import {KartEnvironment} from '../../../apps/training-lab/src/simulator.mjs';
import {createRecordedEnvironment} from '../../../apps/training-lab/src/recording.mjs';
import {readJson,taskDir} from '../../../apps/training-lab/src/storage.mjs';
import {hash,demonstrationAction} from './i5gs-demonstration.mjs';
import {course,corners} from './highway-driving.mjs';

export function previewAction(env, road, profile, obs, station, lastBoost, predict) {
  if (profile.native) return predict();
  const speed = obs[0]*100;
  const ahead = Math.max(12, Math.min(58, speed*profile.look));
  const center = road.sample(station+ahead);
  const reference = env.reference.ahead(ahead);
  const {forward,right,position} = env.vehicle.body;
  const dx = center.x-position.x + (reference ? profile.mix*(reference.x-center.x) : 0);
  const dz = center.z-position.z + (reference ? profile.mix*(reference.z-center.z) : 0);
  const error = Math.atan2(dx*right.x+dz*right.z+(profile.shift??0), dx*forward.x+dz*forward.z);
  const steer = Math.abs(error)>(profile.deadband??.032) ? Math.sign(error) : 0;
  let limit = 105;
  for (const distance of [0,15,35,65,100]) {
    const curvature = Math.max(.0001,Math.abs(road.sample(station+distance).curve));
    const entryLimit = Math.sqrt(profile.grip/curvature + 2*(profile.braking??28)*distance);
    limit = Math.min(limit,entryLimit);
  }
  if (speed>limit+(profile.margin??1)) return steer<0 ? 9 : steer>0 ? 10 : 8;
  let action = steer<0 ? 1 : steer>0 ? 2 : 0;
  if (profile.demo) action = demonstrationAction(env,obs,action).action;
  if (profile.boost && action<=2 && env.elapsed-lastBoost.at>=192 && Math.abs(error)<.18 && speed<limit-2) {
    if (obs[29]) action+=12;
    else if (obs[4]>0) action+=5;
    if (action>2) lastBoost.at=env.elapsed;
  }
  return action;
}

export async function createPreviewRace(model, recorded=false) {
  const saved=readJson(path.join(taskDir(model.id),model.kind+'.json'));
  assert.equal(createHash('sha256').update(JSON.stringify([saved.config,saved.policy])).digest('hex'),model.fingerprint);
  assert.equal(saved.signature.referenceHash,hash+':0');
  const env=recorded?await createRecordedEnvironment(saved.config):await KartEnvironment.create(saved.config);
  assertCompatible(saved,env.signature);
  const policy=new Policy(saved.config,saved.policy),road=course(env.track.route);
  function race(plan,offset) {
    assert.equal(plan.segments.length,2*corners.length);
    let obs=env.reset(offset),key=0;
    const sectorHits=Array(2*corners.length).fill(0),lastBoost={at:-Infinity};
    while (!env.done) {
      const distance=Math.max(0,env.previousDistance);
      const lap=Math.min(1,Math.floor(distance/env.track.length)),station=distance-lap*env.track.length;
      key=Math.max(key,lap*corners.length+corners.findLastIndex(c=>c.start<=station));
      const action=previewAction(env,road,plan.segments[key],obs,station,lastBoost,()=>policy.predict(obs,true).action);
      const before=env.vehicle.runtime.resultCrashCount;
      obs=env.step(action).observation;
      sectorHits[key]+=env.vehicle.runtime.resultCrashCount-before;
    }
    const result=env.result();
    assert.equal(result.collisions,sectorHits.reduce((a,b)=>a+b,0));
    return {offset,...result,sectorHits};
  }
  return {race,replay:()=>env.replay(),dispose:()=>policy.dispose()};
}
