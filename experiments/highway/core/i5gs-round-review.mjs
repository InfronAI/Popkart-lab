// Spatial comparison on the reference clock. A visible drift can outlast a Shift press.
import assert from 'node:assert/strict';
import path from 'node:path';
import {atomicJson,readJson} from '../../../apps/training-lab/src/storage.mjs';
import {drifts,exceeds,nitros,laps,frames,hash} from './i5gs-demonstration.mjs';
import {corners} from './highway-driving.mjs';
import {planId,median} from './scoring.mjs';

const referenceHash=hash+':0';
const offsets=[-.3,0,.3];
const rounded=n=>Math.round(n*1000)/1000;

function referenceSector(route,event) {
  const frame=frames.find(f=>f[0]===event.start);
  const pos=[frame[1],frame[2],frame[3]];
  let travelled=0,best=Infinity,station=0;
  for(let i=1;i<route.length;i++) {
    const a=route[i-1],d=route[i].map((x,j)=>x-a[j]),length=Math.hypot(...d);
    if (!length) continue;
    const t=Math.max(0,Math.min(1,d.reduce((sum,v,j)=>sum+v*(pos[j]-a[j]),0)/(length*length)));
    const distance=Math.hypot(...a.map((v,j)=>v+t*d[j]-pos[j]));
    if(distance<best){best=distance;station=travelled+t*length;}
    travelled+=length;
  }
  const lap=Number(event.start>=laps[1].startMs);
  return {sector:lap*corners.length+corners.findLastIndex(c=>c.start<=station),station:rounded(station)};
}

export function measureReferenceRace(replay) {
  const ref=replay.referenceComparison;
  assert.equal(ref.hash,referenceHash);
  assert.equal(ref.samples.length,replay.poses.length);
  assert.ok(ref.samples.length>1);
  const windows=[...drifts.map(e=>({...e,type:'drift'})),...exceeds.map(e=>({...e,type:'ex'})),...nitros.map(e=>({...e,type:'nitro'}))];
  const events=windows.map(w=>({type:w.type,start:w.start,end:w.end,...referenceSector(replay.route,w),
    reachedMs:0,activeMs:0,longestMs:0,streak:0,deviationSum:0,entryDeviationM:null,exitKph:null}));
  let pathSum=0,totalMs=0;
  const errors=[];
  for(let i=0;i+1<ref.samples.length;i++){
    const [ms,index,f,deviation]=ref.samples[i],next=ref.samples[i+1];
    assert.equal(ms,replay.poses[i][0]);
    const dt=next[0]-ms,status=replay.poses[i][8];
    const t=ref.points[index][2]+f*(ref.points[index+1][2]-ref.points[index][2]);
    pathSum+=deviation*dt;totalMs+=dt;errors.push(deviation);
    for(const w of events) {
      if(t<w.start || t>=w.end){w.streak=0;continue;}
      const active=w.type==='drift'?status&128:w.type==='ex'?status&32768:([1,2].includes(status&7)||((status&8192)&&!(status&4096)));
      w.reachedMs+=dt;w.deviationSum+=deviation*dt;w.entryDeviationM??=rounded(deviation);
      w.exitKph=rounded(next[4]*3.6);
      w.streak=active?w.streak+dt:0;
      if(active) w.activeMs+=dt;
      w.longestMs=Math.max(w.longestMs,w.streak);
    }
  }
  errors.sort((a,b)=>a-b);
  return {completed:replay.result.completed,timeMs:replay.result.timeMs,collisions:replay.result.collisions,
    meanRouteErrorM:rounded(pathSum/totalMs),p90RouteErrorM:rounded(errors[Math.floor(errors.length*.9)]),
    events:events.map(({streak,deviationSum,...w})=>({...w,meanDeviationM:w.reachedMs?rounded(deviationSum/w.reachedMs):null}))};
}

function summarize(rows) {
  const result={finishes:rows.filter(r=>r.completed).length,races:rows.length,collisions:rows.reduce((n,r)=>n+r.collisions,0),
    medianMs:median(rows.map(r=>r.timeMs)),meanRouteErrorM:rounded(rows.reduce((s,r)=>s+r.meanRouteErrorM,0)/rows.length)};
  for(const type of ['drift','ex','nitro']){
    const events=rows[0].events.filter(w=>w.type===type);
    result[type]={observed:events.length,coveredPerRace:rows.map(r=>r.events.filter(w=>w.type===type&&w.activeMs>0).length)};
  }
  return result;
}

function nextFocus(rows,visits) {
  const gaps=rows[0].events.flatMap((e,i)=>{
    if(e.type!=='drift')return [];
    const data=rows.map(r=>r.events[i]).filter(w=>w.reachedMs);
    if(!data.length)return [];
    const coverage=data.reduce((s,w)=>s+w.longestMs/w.reachedMs,0)/data.length;
    const error=median(data.map(w=>w.entryDeviationM));
    return [{event:i+1,sector:e.sector,station:e.station,start:e.start,end:e.end,durationMs:e.end-e.start,entryErrorM:error,
      continuousFraction:rounded(coverage),coveredStarts:data.filter(w=>w.activeMs>0).length,reachedStarts:data.length}];
  });
  assert.ok(gaps.length,'Current replay did not reach a comparable demonstration segment');
  // Prefer a longer missing manoeuvre. Alternate unresolved events instead of endlessly retrying the same one.
  const ranked=gaps.sort((a,b)=>(visits[a.event]??0)-(visits[b.event]??0) ||
    (1-b.continuousFraction)*b.durationMs-(1-a.continuousFraction)*a.durationMs);
  const w=ranked[0];
  const target=w.entryErrorM>7?'entry-line':'drift-sequence';
  return {...w,target,hypothesis:target==='entry-line'?'First reduce entry line error, check if demonstration drift initiation can be restored.':'Compare drift initiation and release timing on the same entry line, check continuous drift and exit effect.'};
}

export async function reviewRound({dir,round,parent,candidate,kept,comparison,record,otherCandidates=[]}) {
  const file=path.join(dir,'reference-reviews',round+'.json');
  const identity={format:1,reference:referenceHash,round,parent:planId(parent),candidate:planId(candidate),kept:planId(kept),comparison:planId(comparison)};
  const existing=readJson(file,null);
  if(existing){assert.deepEqual(existing.identity,identity,'Replay inconsistent with current round results or model');return existing;}
  const measured={};
  for(const plan of [parent,candidate,kept,...otherCandidates]){
    const id=planId(plan);
    if(!measured[id]){
      const rows=await record(plan,offsets);
      assert.equal(rows.length,offsets.length);
      measured[id]={summary:summarize(rows),rows};
    }
  }
  const prior=round?readJson(path.join(dir,'reference-reviews',(round-1)+'.json'),null):null;
  const testedFocus=comparison.referenceFocus??prior?.next??null;
  const before=measured[identity.parent],after=measured[identity.candidate];
  const delta={pairedMedianMs:median(after.rows.map((r,i)=>r.timeMs-before.rows[i].timeMs)),
    collisions:after.summary.collisions-before.summary.collisions,meanRouteErrorM:rounded(after.summary.meanRouteErrorM-before.summary.meanRouteErrorM)};
  if(testedFocus){
    const index=testedFocus.event-1;
    delta.focus=after.rows.map((r,i)=>({offset:offsets[i],before:before.rows[i].events[index],after:r.events[index]}));
  }
  const visits={...prior?.visits};
  if(testedFocus)visits[testedFocus.event]=(visits[testedFocus.event]??0)+1;
  const next=nextFocus(measured[identity.kept].rows,visits);
  const conclusion=round===0?'Freeze initial measurements of parent run':identity.kept===identity.parent?'Parent run retained this round':'This round uses candidate';
  const summary=measured[identity.kept].summary;
  const analysis=[
    conclusion+'Candidate start diagnosis relative to parent run, two-lap pairing median time difference '+delta.pairedMedianMs+' ms, collision difference '+delta.collisions+' times, average route error change '+delta.meanRouteErrorM+' m.',
    'retained run’s average route error '+summary.meanRouteErrorM+' m. Each start has visible drift demonstration sections: '+summary.drift.coveredPerRace.join(', ')+', total sections: '+summary.drift.observed+' .',
    'Next round validates # '+next.event+' demonstration drift (K'+next.sector+'). Entry route error median '+next.entryErrorM+' m, average proportion of longest continuous drift to section passage time '+rounded(next.continuousFraction*100)+'%.'+next.hypothesis
  ];
  const review={identity,offsets,testedFocus,delta,measured,visits,next,analysis};
  atomicJson(file,review);
  return review;
}

export function reviewSearchState(dir,state,recorder) {
  const round=state.round,kept=state.plan??state.best;
  const comparison=round?readJson(path.join(dir,'rounds',String(round),'comparison.json')):(state.source?{inheritedFrom:state.source}:{});
  const candidate=round?(comparison.candidate??comparison.screen.find(row=>row.id===comparison.winnerId).plan):kept;
  return reviewRound({dir,round,comparison,parent:comparison.parent??kept,candidate,kept,
    record:(plan,starts)=>starts.map(offset=>{
      recorder.race(plan,offset);
      return measureReferenceRace(recorder.replay());
    })});
}

export function checkFocus(focus,before,after) {
  const measure=rows=>rows.map(r=>{
    const e=r.events[focus.event-1];
    assert.ok(e?.type==='drift' && e.start===focus.start);
    return {entryDeviationM:e.entryDeviationM,continuousFraction:e.reachedMs?e.longestMs/e.reachedMs:null,finished:r.completed};
  });
  const a=measure(before),b=measure(after);
  const metric=focus.target==='entry-line'?'entryDeviationM':'continuousFraction';
  const known=a.every((r,i)=>r[metric]!==null && b[i]?.[metric]!==null && b[i].finished);
  const delta=known?median(a.map((r,i)=>b[i][metric]-r[metric])):null;
  return {event:focus.event,metric,before:a,after:b,pairedMedianDelta:delta,
    passed:known && (metric==='entryDeviationM'?delta<=0:delta>=0)};
}

export async function referenceGate(focus,parent,candidate,record) {
  return checkFocus(focus,await record(parent,offsets),await record(candidate,offsets));
}
