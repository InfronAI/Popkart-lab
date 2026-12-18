import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {atomicJson,readJson} from '../../../apps/training-lab/src/storage.mjs';
import {canonicalCode} from '../../../apps/training-lab/src/fingerprint.mjs';
import {runUnderLock} from '../../shared/process-lock.mjs';
import {hash} from '../core/i5gs-demonstration.mjs';
import {createCornerRace} from '../core/i5gs-corner-race.mjs';
import {reviewSearchState,referenceGate,measureReferenceRace} from '../core/i5gs-round-review.mjs';
import {corners} from '../core/highway-driving.mjs';
import {compareRanks,median,planId,raceRank} from '../core/scoring.mjs';

const [mode,output,seedFile]=process.argv.slice(2);
if(!['once','continuous','review'].includes(mode)||!output) {
  throw Error('Usage: evolve-i5gs-corners once|continuous|review output_dir [initial_frozen_run.json]');
}
const dir=path.resolve(output),file=path.join(dir,'state.json');
runUnderLock(dir,'corners.lock','I5GS_CORNERS_DIRECTORY');
const signature=createHash('sha256');
signature.update(canonicalCode(readFileSync(new URL('../core/i5gs-round-review.mjs',import.meta.url),'utf8')));
for(const filename of ['./evolve-i5gs-corners.mjs','../core/i5gs-corner-race.mjs','../core/i5gs-reference-steering.mjs','../core/scoring.mjs']) {
  signature.update(canonicalCode(readFileSync(new URL(filename,import.meta.url),'utf8')));
}
const version=signature.update(JSON.stringify(corners)).digest('hex');
let state=readJson(file,null);
const initializing=state===null;
if(!state) {
  if(!seedFile) throw Error('Initial run requires frozen run with model fingerprint');
  const seed=readJson(path.resolve(seedFile));
  assert.equal(seed.referenceSha256,hash);
  assert.equal(seed.variants.length,1);
  const [v]=seed.variants;
  assert.ok(Object.keys(v).every(k=>['base','name','adjust','rules','tracking','rescue'].includes(k)));
  const validLaps=laps=>Array.isArray(laps)&&laps.length>0&&laps.every(l=>l===0||l===1);
  const integerAction=id=>Number.isInteger(id)&&id>=0&&id<15;
  for(const r of v.rules??[]) {
    assert.ok(Object.keys(r).every(k=>['s','action','hold','laps'].includes(k)));
    assert.ok(validLaps(r.laps)&&Number.isFinite(r.s)&&r.s>=0&&integerAction(r.action)&&r.hold>0);
  }
  for(const r of v.tracking??[]) {
    assert.ok(validLaps(r.laps)&&r.start>=0&&r.start<r.end&&[8,20,40,75].includes(r.ahead));
    assert.ok([r.start,r.end,r.shift,r.slip,r.brakeKmh].every(Number.isFinite));
  }
  if(v.rescue) {
    const r=v.rescue;
    assert.ok(r.keys.every(key=>Number.isInteger(key)&&key>=0&&key<2*corners.length));
    assert.ok(r.hold>0&&r.angle>0&&r.maxKmh>0&&integerAction(r.action));
  }
  state={version,reference:hash,...(seed.source&&{source:seed.source}),seedId:planId(seed),model:seed.model,adjust:v.adjust??{},round:0,
    best:{rules:v.rules??[],tracking:v.tracking??[],...(v.rescue&&{rescue:v.rescue})},order:[]};
}
assert.equal(state.version,version,'Search protocol changed, start frozen run in separate directory');
assert.equal(state.reference,hash);
if(seedFile) assert.equal(state.seedId,planId(readJson(path.resolve(seedFile))));
const simulator=await createCornerRace(state.model,state.adjust);
if(initializing) atomicJson(file,state);
const fixed=[-.4,-.2,0,.2,.4];
const count=corners.length*2;
function grid(round,group,n) {
  return Array.from({length:n},(_,i)=>{
    const seed=createHash('sha256').update([hash,round,group,i].join('/')).digest().readUInt32BE(0);
    return -.4+.8*(i+seed/2**32)/n;
  });
}
function evaluate(plan,offsets) {
  return offsets.map(offset=>simulator.race(plan,offset));
}
function compare(rows,control) {
  assert.deepEqual(rows.map(r=>r.offset),control.map(r=>r.offset));
  const [dnf,hits,,worst]=raceRank(rows);
  const [oldDnf,oldHits,,oldWorst]=raceRank(control);
  const gain=median(rows.map((r,i)=>control[i].timeMs-r.timeMs));
  return {gain,hits,worst,passed:!dnf&&hits<=oldHits&&worst<=oldWorst&&gain>=0&&
    (oldDnf>0||hits<oldHits||worst<oldWorst||gain>0)};
}
// Visit both laps of every sector once per cycle, prioritizing recent collision sites.
function candidates(key,cycle,focus) {
  const lap=Math.floor(key/corners.length),index=key%corners.length;
  const {start,apex}=corners[index];
  const end=corners[index+1]?.start??simulator.length;
  const mid=Math.min(end,Math.max(start+32,apex+32));
  const parameters=cycle%2===0?[[20,-6,125],[20,6,125],[40,-3,170],[40,3,170]]:
    [[20,-3,155],[20,3,155],[40,-6,210],[40,6,210]];
  const plans=parameters.map(([ahead,shift,brakeKmh],i)=>{
    const length=mid-start;
    const from=i<2?start:start+Math.round(length*.2);
    const to=cycle%3===0?mid:cycle%3===1?end:Math.min(end,mid+35);
    const segment={start:from,end:to,laps:[lap],ahead,shift,slip:0,brakeKmh};
    const tracking=[];
    // Retain the old policy on the other lap and either side of the replacement interval.
    for(const r of state.best.tracking) {
      if(!r.laps.includes(lap)||r.end<=from||r.start>=to) {tracking.push(r);continue;}
      const others=r.laps.filter(l=>l!==lap);
      if(others.length) tracking.push({...r,laps:others});
      if(r.start<from) tracking.push({...r,laps:[lap],end:from});
      if(r.end>to) tracking.push({...r,laps:[lap],start:to});
    }
    return {...state.best,tracking:[...tracking,segment]};
  });
  if(focus.target==='drift-sequence'){
    const s=Math.max(start,Math.min(end-8,focus.station));
    for(const action of [3,4]){
      // Keep the reference tracking outside the short initiation window.
      const tracking=state.best.tracking.flatMap(r=>{
        if(!r.laps.includes(lap)||r.end<=s||r.start>=s+8)return [r];
        const rest=r.laps.filter(l=>l!==lap);
        return [...(rest.length?[{...r,laps:rest}]:[]),...(r.start<s?[{...r,laps:[lap],end:s}]:[]),
          ...(r.end>s+8?[{...r,laps:[lap],start:s+8}]:[])];
      });
      plans.push({...state.best,tracking,rules:[...state.best.rules,{s,laps:[lap],action,hold:64}]});
    }
  }
  return plans;
}
async function generation(focus) {
  const round=state.round+1,folder=path.join(dir,'rounds',String(round));
  const development=grid(round,'development',4);
  const parent=state.best,parentId=planId(parent);
  const control=evaluate(parent,development);
  const key=focus.sector;
  const screen=candidates(key,Math.floor((round-1)/count),focus).map(plan=>{
    const rows=evaluate(plan,development);
    return {plan,id:planId(plan),rows,rank:raceRank(rows)};
  }).sort((a,b)=>compareRanks(a.rank,b.rank)||a.id.localeCompare(b.id));
  const winner=screen[0],groups=[];
  const screened=winner.rows.every(r=>r.completed)&&compareRanks(winner.rank,raceRank(control))<0;
  if(screened) {
    for(const offsets of [fixed,grid(round,'holdout-a',11),grid(round,'holdout-b',11)]) {
      const before=evaluate(parent,offsets),after=evaluate(winner.plan,offsets);
      groups.push({before,after,...compare(after,before)});
    }
  }
  const performancePassed=groups.length===3&&groups.every(g=>g.passed);
  const referenceCheck=performancePassed?await referenceGate(focus,parent,winner.plan,(plan,starts)=>starts.map(offset=>{
    recorder.race(plan,offset);return measureReferenceRace(recorder.replay());
  })):null;
  const adopted=performancePassed && referenceCheck.passed;
  if(adopted) {
    const recording=await createCornerRace(state.model,state.adjust,true);
    try {
      assert.deepEqual(recording.race(winner.plan,0),groups[0].after[2]);
      atomicJson(path.join(folder,'central-replay.json'),recording.replay());
    } finally {recording.dispose();}
  }
  const best=adopted?winner.plan:parent;
  atomicJson(path.join(folder,'comparison.json'),{version,reference:hash,round,key,referenceFocus:focus,referenceCheck,corner:corners[key%corners.length].name,
    parentId,parent,control,screen,winnerId:winner.id,groups,adopted,bestId:planId(best)});
  state={...state,best,round};
  atomicJson(file,state);
  console.log(JSON.stringify({round,key,adopted,bestId:planId(best),screened,groups:groups.map(g=>g.passed)}));
}
const recorder=await createCornerRace(state.model,state.adjust,true);
try {
  let review=await reviewSearchState(dir,state,recorder);
  if(mode!=='review')do {
    await generation(review.next);
    review=await reviewSearchState(dir,state,recorder);
  } while(mode==='continuous');
} finally {recorder.dispose();simulator.dispose();}
