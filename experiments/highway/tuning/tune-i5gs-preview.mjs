import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {canonicalCode} from '../../../apps/training-lab/src/fingerprint.mjs';
import {readJson,atomicJson} from '../../../apps/training-lab/src/storage.mjs';
import {runUnderLock} from '../../shared/process-lock.mjs';
import {hash} from '../core/i5gs-demonstration.mjs';
import {createPreviewRace} from '../core/i5gs-preview.mjs';
import {reviewSearchState,referenceGate,measureReferenceRace} from '../core/i5gs-round-review.mjs';
import {corners} from '../core/highway-driving.mjs';
import {compareRanks,raceRank,median,planId} from '../core/scoring.mjs';

const [mode,output,seedFile]=process.argv.slice(2);
if (!['once','continuous','review'].includes(mode)||!output) throw Error('Usage: tune-i5gs-preview once|continuous|review output_dir [frozen_config.json]');
const dir=path.resolve(output),filename=path.join(dir,'state.json');
runUnderLock(dir,'preview.lock','I5GS_PREVIEW_DIRECTORY');
const signature=createHash('sha256');
signature.update(canonicalCode(readFileSync(new URL('../core/i5gs-round-review.mjs',import.meta.url),'utf8')));
for (const source of ['./tune-i5gs-preview.mjs','../core/i5gs-preview.mjs','../core/i5gs-demonstration.mjs',
  '../core/highway-driving.mjs','../core/scoring.mjs']) {
  signature.update(canonicalCode(readFileSync(new URL(source,import.meta.url),'utf8')));
}
const version=signature.digest('hex');
const width=corners.length;
let state=readJson(filename,null);
const existing=state!==null;
if (!existing) {
  if (!seedFile) throw Error('Initial launch requires frozen model and per-corner plan');
  const seed=readJson(path.resolve(seedFile));
  assert.equal(seed.reference,hash);
  assert.equal(seed.plan.segments.length,2*width);
  const segments=seed.plan.segments.map(({name,...parameters})=>{
    if (parameters.native===true) {assert.deepEqual(parameters,{native:true});return parameters;}
    const fields=['look','mix','grip','braking','margin','deadband','shift','demo','boost'];
    assert.ok(Object.keys(parameters).every(k=>fields.includes(k)),'unknown forward view parameter');
    for (const [key,value] of Object.entries(parameters)) {
      if (key==='boost'||key==='demo') assert.equal(typeof value,'boolean');
      else assert.ok(Number.isFinite(value));
    }
    assert.ok(parameters.look>0 && parameters.mix>=0 && parameters.mix<=1 && parameters.grip>0
      && (parameters.braking??28)>0 && (parameters.deadband??.032)>=0);
    return parameters;
  });
  state={version,reference:hash,...(seed.source&&{source:seed.source}),seedId:planId(seed),model:seed.model,round:0,plan:{segments},order:[]};
}
assert.equal(state.version,version,'Search protocol inconsistent, please use new experiment directory');
assert.equal(state.reference,hash);
if (seedFile) assert.equal(state.seedId,planId(readJson(path.resolve(seedFile))));
const simulator=await createPreviewRace(state.model);
if (!existing) atomicJson(filename,state);
function starts(round,group,size) {
  return Array.from({length:size},(_,i)=>{
    const fraction=createHash('sha256').update([state.seedId,round,group,i].join('/')).digest().readUInt32BE()/2**32;
    return -.4+.8*(i+fraction)/size;
  });
}
function evaluate(plan,offsets) {return offsets.map(offset=>simulator.race(plan,offset));}
function compare(rows,control) {
  assert.deepEqual(rows.map(r=>r.offset),control.map(r=>r.offset));
  const [failed,hits,,worst]=raceRank(rows),[oldFailed,oldHits,,oldWorst]=raceRank(control);
  const gain=median(rows.map((r,i)=>control[i].timeMs-r.timeMs));
  const passed=failed===0&&hits<=oldHits&&worst<=oldWorst&&gain>=0&&(oldFailed>0||hits<oldHits||worst<oldWorst||gain>0);
  return {gain,hits,worst,passed};
}
// Alternate lap-specific corrections and applying the same operation on both laps.
function variants(key,cycle,focus) {
  const segments=state.plan.segments,source=segments[key];
  const high=source.native ? {look:.85,mix:.65,grip:60,braking:38,demo:true,boost:true} : source;
  const step=1/(1+Math.floor(cycle/4)),otherLap=(key+width)%(2*width);
  const changes=[
    {...high,shift:(high.shift??0)-2*step}, {...high,shift:(high.shift??0)+2*step},
    {...high,grip:Math.max(15,high.grip*(1-.18*step))}, {...high,grip:Math.min(160,high.grip*(1+.18*step))},
  ];
  if (cycle%2===1) {
    changes.push({...high,look:Math.max(.3,high.look-.15*step)}, {...high,look:Math.min(1.4,high.look+.15*step)});
  } else {
    changes.push({...high,mix:Math.max(0,high.mix-.2*step)}, {...high,mix:Math.min(1,high.mix+.2*step)});
  }
  changes.push({...high,mix:1,demo:true});
  if(focus.target==='drift-sequence') changes.push({...high,demo:!high.demo});
  const unique=new Map();
  for (const change of changes) {
    const plan={segments:segments.map((old,i)=>i===key||(cycle%2===1&&i===otherLap)?change:old)};
    unique.set(planId(plan),plan);
  }
  unique.delete(planId(state.plan));
  return [...unique.values()];
}
async function generation(focus){
  const round=state.round+1,cycle=Math.floor((round-1)/(2*width));
  const parent=state.plan,development=starts(round,'select',3),control=evaluate(parent,development);
  const key=focus.sector,folder=path.join(dir,'rounds',String(round));
  const screened=variants(key,cycle,focus).map(plan=>{
    const rows=evaluate(plan,development);
    return {changed:plan.segments[key],id:planId(plan),rank:raceRank(rows),rows,plan};
  }).sort((a,b)=>compareRanks(a.rank,b.rank)||a.id.localeCompare(b.id));
  const best=screened[0],groups=[];
  if (!best.rank[0] && compareRanks(best.rank,raceRank(control))<0) {
    for (const offsets of [[-.4,-.2,0,.2,.4],starts(round,'a',11),starts(round,'b',11)]) {
      const before=evaluate(parent,offsets),after=evaluate(best.plan,offsets);
      groups.push({before,after,...compare(after,before)});
    }
  }
  const performancePassed=groups.length===3&&groups.every(g=>g.passed);
  const referenceCheck=performancePassed?await referenceGate(focus,parent,best.plan,(plan,starts)=>starts.map(offset=>{
    recorder.race(plan,offset);return measureReferenceRace(recorder.replay());
  })):null;
  const adopted=performancePassed && referenceCheck.passed;
  if (adopted) {
    const recorder=await createPreviewRace(state.model,true);
    try {
      assert.deepEqual(recorder.race(best.plan,0),groups[0].after[2]);
      atomicJson(path.join(folder,'central-replay.json'),recorder.replay());
    } finally {recorder.dispose();}
  }
  const plan=adopted?best.plan:parent;
  atomicJson(path.join(folder,'comparison.json'),{version,round,key,referenceFocus:focus,referenceCheck,corner:corners[key%width].name,
    parent,control,screened:screened.map(({plan,...result})=>result),candidate:best.plan,groups,adopted,bestId:planId(plan)});
  state={...state,round,plan};
  atomicJson(filename,state);
  console.log(JSON.stringify({round,key,adopted,bestId:planId(plan),gates:groups.map(g=>g.passed)}));
}
const recorder=await createPreviewRace(state.model,true);
try {
  let review=await reviewSearchState(dir,state,recorder);
  if(mode!=='review')do {
    await generation(review.next);
    review=await reviewSearchState(dir,state,recorder);
  } while(mode==='continuous');
} finally {recorder.dispose();simulator.dispose();}
