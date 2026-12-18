import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { requireLab } from '../shared/workspace.mjs';
import { hash, id, laps, drifts, exceeds, nitros, demonstrationAction } from '../highway/core/i5gs-demonstration.mjs';
import { validateConfig } from '../../apps/training-lab/src/config.mjs';
import { KartEnvironment, guideAction } from '../../apps/training-lab/src/simulator.mjs';
import { Policy, Random, decisionObservation, assertCompatible } from '../../apps/training-lab/src/policy.mjs';
import { atomicJson, readJson } from '../../apps/training-lab/src/storage.mjs';

const [stage, output, parentPath, eventNumber] = process.argv.slice(2);
assert.ok(output && ((stage === 'sft' && !parentPath) || (stage === 'contrast' && parentPath)), 'Usage: fit-i5gs sft output_dir or fit-i5gs contrast output_dir PPO_checkpoint');
const tf = requireLab('@tensorflow/tfjs');
const parent = parentPath ? readJson(parentPath) : null;
const config = parent?.config ?? validateConfig({ referenceId:id, trackId:'village_R01', vehicleId:1587, laps:2, seed:73, guidance:1.3,
  exceedPolicy:true, exceedFadeSteps:4096, totalSteps:16384, learningRate:0.00007, imitationWeight:0.24, collisionPenalty:4, evaluationEvery:4 });
assert.equal(config.referenceId,id);
assert.equal(config.referencePlayer,0);
const env = await KartEnvironment.create(config);
assert.equal(env.signature.referenceHash, hash + ':0');
if (parent) assertCompatible(parent,env.signature);
mkdirSync(output,{recursive:true});
assert.ok(!existsSync(path.join(output,'model.json')),'Model already exists in training directory');
const analysis = {hash,player:'i5gs',laps,drifts,exceeds,nitros};
atomicJson(path.join(output,'demonstration.json'),analysis);
const policy = new Policy(config,parent?.policy);
const initialHash = createHash('sha256').update(JSON.stringify((await policy.serialize()).weights)).digest('hex');
const rng = new Random(config.seed + (parent ? 1009 : 0));
const pool = [], focused = [];
const focus=eventNumber===undefined?null:drifts[Number(eventNumber)-1];
if(eventNumber!==undefined)assert.ok(stage==='contrast' && Number.isInteger(Number(eventNumber)) && focus,'Unknown demonstration event');
// Roll out the spatial teacher at multiple starts. For contrastive updates, collect
// on the PPO policy as well, including the off-line states it actually visits.
for (const [index,offset] of [-.31,-.12,.12,.31].entries()) {
  let obs = env.reset(offset);
  while (!env.done) {
    const input = decisionObservation(obs,config,0,true);
    const guided = guideAction(input);
    const {action,type} = demonstrationAction(env,obs,guided);
    const prediction = policy.predictInput(input,true).action;
    let negative = prediction;
    if (negative === action) {
      const steer = env.actions[action].steer;
      if (type === 'drift') negative = steer > 0 ? 3 : 4;
      else if (type === 'ex' || type === 'nitro') negative = steer < 0 ? 1 : steer > 0 ? 2 : 0;
      else negative = steer < 0 ? 2 : steer > 0 ? 1 : action === 8 ? 0 : 8;
    }
    assert.notEqual(negative,action);
    const row={input,guided,action,negative,type};
    pool.push(row);
    if(focus){
      const match=env.reference.current,a=env.reference.points[match.index],b=env.reference.points[match.index+1];
      const t=a.time+(b.time-a.time)*(match.distance-a.distance)/(b.distance-a.distance);
      if(t>=focus.start-450 && t<focus.end)focused.push(row);
    }
    obs=env.step(parent && index%2 ? prediction : action).observation;
  }
}
if(focus)assert.ok(focused.length,'No samples collected for this round’s validation interval');
const groups=Object.groupBy(pool,row=>row.type);
assert.ok(groups.drift?.length && groups.line?.length);
const counts=Object.fromEntries(Object.entries(groups).map(([k,v])=>[k,v.length]));
const opt=tf.train.adam(parent ? 0.00012 : 0.002);
const batches=parent ? 90 : 400;
for(let batch=0;batch<batches;batch++){
  const rows=Array.from({length:64},(_,i)=>{
    const group=focus && i%4===3 ? focused : i%8===0 ? groups.drift : i%16===1 ? groups.ex : i%16===2 ? groups.nitro : pool;
    const candidates=group?.length ? group : pool;
    return candidates[Math.floor(rng.next()*candidates.length)];
  });
  tf.tidy(()=>{
    const xs=tf.tensor2d(rows.map(r=>r.input));
    const oneHot=key=>tf.oneHot(tf.tensor1d(rows.map(r=>r[key]),'int32'),policy.actionCount);
    const prior=oneHot('guided'), positive=oneHot('action'), negative=oneHot('negative');
    const loss=opt.minimize(()=>{
      const logits=policy.forward(xs,prior).logits;
      if(!parent) return tf.losses.softmaxCrossEntropy(positive,logits);
      // Two-action contrastive softmax: make the demonstrated maneuver more
      // likely than the mismatched action at the same observation.
      return tf.softplus(logits.mul(negative.sub(positive)).sum(1)).mean();
    },true,policy.variables.slice(0,6));
    assert.ok(Number.isFinite(loss.dataSync()[0]));
  });
}
const serialized=await policy.serialize();
delete serialized.optimizer;
const provenance={stage,referenceHash:env.signature.referenceHash,seed:config.seed,initialWeights:initialHash,
  fromRandom:!parent,...(focus&&{referenceEvent:Number(eventNumber),focusedSamples:focused.length,focusedSlotsPerBatch:16}),parentTask:parent?.taskId??null,batches,batchSize:64,labelCounts:counts};
atomicJson(path.join(output,'model.json'),{format:'kart-ai-checkpoint-v1',signature:env.signature,config,
  savedAt:new Date().toISOString(),policy:serialized,i5gsTraining:provenance});
atomicJson(path.join(output,'training.json'),provenance);
policy.dispose(); opt.dispose();
console.log(provenance);
