import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {Policy, assertCompatible} from '../../../apps/training-lab/src/policy.mjs';
import {KartEnvironment} from '../../../apps/training-lab/src/simulator.mjs';
import {createRecordedEnvironment} from '../../../apps/training-lab/src/recording.mjs';
import {readJson, taskDir} from '../../../apps/training-lab/src/storage.mjs';
import {hash} from './i5gs-demonstration.mjs';
import {corners} from './highway-driving.mjs';
import {recoveryOverride,referenceSteering} from './i5gs-reference-steering.mjs';

// The neural checkpoint and head adjustment are fixed throughout this search.
export async function createCornerRace(model, adjustment, recorded=false) {
  assert.ok(['best','latest'].includes(model.kind));
  const saved=readJson(path.join(taskDir(model.id),model.kind+'.json'));
  const digest=createHash('sha256').update(JSON.stringify([saved.config,saved.policy])).digest('hex');
  assert.equal(digest,model.fingerprint);
  assert.equal(saved.signature.referenceHash,hash+':0');
  const config={...saved.config};
  if(adjustment?.guidance!==undefined) config.guidance=adjustment.guidance;
  for(const [action,delta] of Object.entries(adjustment?.bias??{})) saved.policy.weights[5].values[Number(action)]+=delta;
  const env=recorded?await createRecordedEnvironment(config):await KartEnvironment.create(config);
  assertCompatible(saved,env.signature);
  const policy=new Policy(config,saved.policy);
  function race(plan,offset) {
    let obs=env.reset(offset), until=0, forced=0, key=-1;
    const fired=new Set(), collisions=Array(corners.length*2).fill(0);
    const recover=plan.rescue?recoveryOverride(plan.rescue):null;
    while(!env.done) {
      const distance=Math.max(0,env.previousDistance);
      const lap=Math.min(1,Math.floor(distance/env.track.length));
      const s=distance-lap*env.track.length;
      key=Math.max(key,lap*corners.length+corners.findLastIndex(c=>c.start<=s));
      for(const [i,r] of plan.rules.entries()) {
        const token=lap+':'+i;
        if(fired.has(token)||!r.laps.includes(lap)||s<r.s||s>=r.s+8) continue;
        fired.add(token);forced=r.action;until=env.elapsed+r.hold;
      }
      const tracking=plan.tracking.find(r=>r.laps.includes(lap)&&s>=r.start&&s<r.end);
      const prior=env.vehicle.runtime.resultCrashCount;
      const requested=tracking?referenceSteering(tracking,obs):env.elapsed<until?forced:policy.predict(obs,true).action;
      const action=recover?recover(key,obs,requested,env.elapsed):requested;
      obs=env.step(action).observation;
      collisions[key]+=env.vehicle.runtime.resultCrashCount-prior;
    }
    const result=env.result();
    assert.equal(collisions.reduce((a,b)=>a+b,0),result.collisions);
    return {offset,...result,sectorCollisions:collisions};
  }
  return {race,length:env.track.length,replay:()=>env.replay(),dispose:()=>policy.dispose()};
}
