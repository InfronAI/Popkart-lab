import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { atomicJson, readJson, taskDir } from '../../../apps/training-lab/src/storage.mjs';
import { KartEnvironment } from '../../../apps/training-lab/src/simulator.mjs';
import { Policy, assertCompatible } from '../../../apps/training-lab/src/policy.mjs';
import { request, waitForTask } from '../../shared/lab-client.mjs';
import { runUnderLock } from '../../shared/process-lock.mjs';
import { createRecordedEnvironment } from '../../../apps/training-lab/src/recording.mjs';
import { measureReferenceRace, reviewRound, referenceGate } from '../core/i5gs-round-review.mjs';
import { hash } from '../core/i5gs-demonstration.mjs';
import { median } from '../core/scoring.mjs';

const [mode='once', output='results/i5gs'] = process.argv.slice(2);
assert.ok(['once','continuous','review'].includes(mode));
const dir=path.resolve(output), file=path.join(dir,'state.json');
runUnderLock(dir,'training.lock','I5GS_TRAINING_DIRECTORY');
const state=readJson(file,{reference:hash,round:1,champion:null});
assert.equal(state.reference,hash);
const checkpoint = run => path.join(taskDir(run.id),run.kind+'.json');
async function taskNamed(name, create) {
  const {tasks}=await (await request('state')).json();
  const matches=tasks.filter(t=>t.name===name && t.config.referenceId===hash.slice(0,24));
  assert.ok(matches.length<=1,'Duplicate Task Found');
  return matches[0]??await create();
}
async function fit(stage, folder, parent, focus) {
  const modelFile=path.join(folder,'model.json');
  if(!existsSync(modelFile)) {
    const cli=fileURLToPath(new URL('../../../bin/lab.mjs',import.meta.url));
    execFileSync(process.execPath,[cli,'fit-i5gs',stage,folder,...(parent?[checkpoint(parent)]:[]),...(focus?[String(focus.event)]:[])],{stdio:'inherit'});
  }
  const model=readJson(modelFile);
  assert.equal(model.i5gsTraining.referenceHash,hash+':0');
  assert.equal(model.i5gsTraining.parentTask,parent?.id??null);
  const name=stage==='sft'?'i5gs Original KSV · Zero-Shot SFT':'i5gs · Contrastive Learning '+state.round;
  const task=await taskNamed(name,async()=>(await request('models/import',{name,checkpoint:model})).json());
  const imported={id:task.id,kind:'latest'};
  assert.deepEqual(readJson(checkpoint(imported)).policy.weights,model.policy.weights);
  if (!task.lastRun) {
    if (task.status==='paused') await request('tasks/'+task.id+'/evaluate',{kind:'latest'});
    await waitForTask(task.id,t=>t.status==='paused' && t.lastRun?.checkpoint==='latest');
  }
  return imported;
}
async function runPpo(parent) {
  const config={...readJson(checkpoint(parent)).config,seed:73+state.round,
    learningRate:[0.00007,0.00003,0.0001][(state.round-1)%3]};
  const name='i5gs · PPO '+state.round;
  const task=await taskNamed(name,async()=>(await request('tasks',{name,parentId:parent.id,parentCheckpoint:parent.kind,config})).json());
  assert.equal(task.parentId,parent.id); assert.equal(task.parentCheckpoint,parent.kind);
  state.ppoTask=task.id;atomicJson(file,state);
  const done=await waitForTask(task.id,t=>t.status==='completed');
  return {id:task.id,kind:done.bestMs==null?'latest':'best'};
}
async function evaluate(run, offsets) {
  const model=readJson(checkpoint(run)), env=await KartEnvironment.create(model.config);
  assert.equal(env.signature.referenceHash,hash+':0');assertCompatible(model,env.signature);
  const policy=new Policy(model.config,model.policy);
  try {
    return offsets.map(offset=>{
      let obs=env.reset(offset),driftDecisions=0;
      while(!env.done) {
        const a=policy.predict(obs,true).action;
        if(env.actions[a].drift)driftDecisions++;
        obs=env.step(a).observation;
      }
      return {offset,driftDecisions,...env.result()};
    });
  } finally {policy.dispose();}
}
function passes(rows,controls){
  const hits=rs=>rs.reduce((n,r)=>n+r.collisions,0);
  const worst=rs=>Math.max(...rs.map(r=>r.timeMs));
  const saved=median(rows.map((r,i)=>controls[i].timeMs-r.timeMs));
  return rows.every(r=>r.completed) && saved>=0 && hits(rows)<=hits(controls) && worst(rows)<=worst(controls) &&
    (saved>0 || hits(rows)<hits(controls) || worst(rows)<worst(controls) || controls.some(r=>!r.completed));
}
async function analyze() {
  const round=state.round-1;
  const comparison=round?readJson(path.join(dir,'rounds',String(round),'comparison.json')):{};
  const kept=state.champion;
  // If a candidate was adopted, analyze that policy. Otherwise compare the final contrastive attempt.
  const candidate=comparison.candidates?.findLast(c=>c.adopted)?.run??comparison.candidates?.at(-1)?.run??kept;
  return reviewRound({dir,round,comparison,parent:comparison.parent??kept,candidate,kept,otherCandidates:comparison.candidates?.map(c=>c.run)??[],
    record:recordPolicy});
}
async function recordPolicy(run,offsets){
      const model=readJson(checkpoint(run)),env=await createRecordedEnvironment(model.config);
      assertCompatible(model,env.signature);
      const policy=new Policy(model.config,model.policy);
      try {
        return offsets.map(offset=>{
          let obs=env.reset(offset);
          while(!env.done)obs=env.step(policy.predict(obs,true).action).observation;
          return measureReferenceRace(env.replay());
        });
      } finally {policy.dispose();}
}
async function generation(focus){
  const parent=state.champion, roundDir=path.join(dir,'rounds',String(state.round));
  const ppo=await runPpo(parent);
  const contrast=await fit('contrast',path.join(roundDir,'contrast'),ppo,focus);
  const fixed=[-.4,-.2,0,.2,.4];
  const fresh=fixed.map((_,i)=>-.4+.8*(i+parseInt(createHash('sha256').update(hash+'/'+state.round+'/'+i).digest('hex').slice(0,8),16)/2**32)/fixed.length);
  let incumbent=parent, controls=await evaluate(parent,[...fixed,...fresh]);
  const report={reference:hash,referenceFocus:focus,parent,baseline:controls,candidates:[]};
  for(const run of [ppo,contrast]){
    const rows=await evaluate(run,[...fixed,...fresh]);
    const performancePassed=passes(rows.slice(0,5),controls.slice(0,5)) && passes(rows.slice(5),controls.slice(5));
    const referenceCheck=performancePassed?await referenceGate(focus,incumbent,run,recordPolicy):null;
    const adopted=performancePassed && referenceCheck.passed;
    report.candidates.push({run,comparedTo:incumbent,rows,performancePassed,referenceCheck,adopted});
    if(adopted){incumbent=run;controls=rows;}
  }
  atomicJson(path.join(roundDir,'comparison.json'),{...report,champion:incumbent});
  state.champion=incumbent;state.round++;delete state.ppoTask;atomicJson(file,state);
}
for(;;){
  try {
    if(!state.champion) {
      state.sft=await fit('sft',path.join(dir,'sft'));
      state.champion=state.sft;atomicJson(file,state);
    }
    const review=await analyze();
    if(mode==='review')break;
    await generation(review.next);
    await analyze();
    if(mode==='once')break;
  }
  catch(error){
    if(!['ECONNRESET','ECONNREFUSED','EPIPE','UND_ERR_SOCKET'].includes(error.cause?.code) && error.name!=='TimeoutError')throw error;
    await delay(4000);
  }
}
