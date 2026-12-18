// Compare braking at fixed map positions. Only the central start defines the landmarks.
import assert from 'node:assert/strict';
import { gunzipSync, gzipSync } from 'node:zlib';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createRecordedEnvironment } from '../../apps/training-lab/src/recording.mjs';
import { EX_ACTIONS, KartEnvironment } from '../../apps/training-lab/src/simulator.mjs';

const far = 50, near = 25, exit = 50, pulseSteps = 4;
const rounded = n => Number(n.toFixed(3));

function landmarks(episode, targets, length) {
  const points = [];
  for (const section of targets) {
    const hits = episode.hits.filter(h => h.section === section).map(h => h.lapPct * length / 100).sort((a,b) => a-b);
    const groups = [];
    for (const meters of hits) {
      const current = groups.at(-1);
      if (current && meters - current[0] <= 25) current.push(meters);
      else groups.push([meters]);
    }
    for (const group of groups) {
      const i = Math.floor(group.length / 2);
      const distance = (group[i] + group[Math.floor((group.length - 1) / 2)]) / 2;
      if (distance > far && distance + exit < length) points.push({ section, meters: rounded(distance), pct: rounded(100 * distance / length) });
    }
  }
  return points;
}

async function baseline(config, offset, replay) {
  const env = await KartEnvironment.create(config);
  env.reset(offset);
  const ticks = [];
  const sample = () => {
    const route = env.world.getRouteState(env.vehicle);
    ticks.push({ time: env.elapsed, progress: env.courseProgress(), speed: env.vehicle.displaySpeedKmh(),
      section: route.section, lap: route.lap, collisions: env.vehicle.runtime.resultCrashCount });
  };
  const record = env.recordPose.bind(env);
  env.recordPose = () => { record(); sample(); };
  sample();
  for (const d of replay.decisions) {
    assert.equal(env.elapsed, d.timeMs); env.step(d.action); assert.equal(env.elapsed,d.endMs);
  }
  assert.equal(JSON.stringify(env.poses), JSON.stringify(replay.poses));
  return ticks;
}

async function traverse(config, policy, replay, ticks, offset, start, target, lead) {
  const env = await KartEnvironment.create(config);
  let obs = env.reset(offset);
  for (let i = 0; i < start; i++) obs = env.step(replay.decisions[i].action).observation;
  const begin = env.elapsed, oldCrashes = env.vehicle.runtime.resultCrashCount;
  assert.equal(JSON.stringify(env.poses),JSON.stringify(replay.poses.slice(0,env.poses.length)));
  const samples = [], brakes = [], replaced = [];
  let endTime, startPulse, markTime, markSpeed, crashes = oldCrashes;
  function sample() {
    if (endTime !== undefined) return;
    const distance = env.courseProgress() - target, speed = env.vehicle.displaySpeedKmh();
    const count = env.vehicle.runtime.resultCrashCount;
    samples.push([env.elapsed - begin, rounded(distance), rounded(speed), count - crashes]);
    crashes = count;
    if (markTime === undefined && distance >= 0) { markTime = env.elapsed; markSpeed = rounded(speed); }
    if (distance >= exit) endTime = env.elapsed;
  }
  const record = env.recordPose.bind(env);
  env.recordPose = () => {
    record();
    if (lead === null) {
      const tick = ticks[env.elapsed/16];
      assert.equal(env.courseProgress(),tick.progress);
      assert.equal(env.vehicle.displaySpeedKmh(),tick.speed);
      assert.equal(env.vehicle.runtime.resultCrashCount,tick.collisions);
    }
    sample();
  };
  sample();
  while (!env.done && endTime === undefined && env.elapsed-begin < 15000) {
    const action = policy.predict(obs,true).action, original = EX_ACTIONS[action];
    if (lead === null) assert.equal(action,replay.decisions[env.steps].action);
    if (lead !== null && startPulse === undefined && env.courseProgress() >= target-lead) startPulse = env.elapsed;
    let selected = action;
    if (startPulse !== undefined && env.elapsed - startPulse < pulseSteps * 64) {
      selected = EX_ACTIONS.findIndex(a => a.reverse && a.steer === original.steer);
      assert.ok(selected >= 0);
      if (action !== selected) replaced.push(action);
    }
    if (EX_ACTIONS[selected].reverse)
      brakes.push({ time: env.elapsed, meters: rounded(env.courseProgress()-target), speed: rounded(env.vehicle.displaySpeedKmh()) });
    obs = env.step(selected).observation;
  }
  return { begin, endTime, duration: (endTime ?? env.elapsed) - begin, finished: endTime !== undefined,
    markTime, markSpeed, collisions: crashes-oldCrashes, firstBrake: brakes[0] ?? null,
    brakeSteps: brakes.length, pulseAt: startPulse ?? null, replaced, samples };
}

export async function brakingStudy({config, policy, episodes, dir, checkpoint, length}) {
  const counts = new Map();
  for (const e of episodes) for (const h of e.hits) counts.set(h.section,(counts.get(h.section) || 0) + h.count);
  const targets = [...counts].sort((a,b)=>b[1]-a[1] || a[0]-b[0]).slice(0,2).map(x=>x[0]);
  const center = episodes.find(e=>e.offset===0);
  if (!center) return null;
  const points = landmarks(center,targets,length), passages = [];
  for (const ep of episodes) {
    const bytes = readFileSync(path.join(dir,'study-replays',ep.trace+'.json.gz'));
    assert.equal(createHash('sha256').update(bytes).digest('hex'),ep.trace);
    const replay = JSON.parse(gunzipSync(bytes));
    const ticks = await baseline(config,ep.offset,replay);
    for (const [index,point] of points.entries()) for (let lap=1;lap<=config.laps;lap++) {
      const target = point.meters + length * (lap-1);
      const start = replay.decisions.findIndex(d => ticks[d.timeMs/16].progress >= target-far);
      if (start < 0 || !ticks.some(t=>t.progress >= target+exit)) continue;
      const entry = ticks.find(t=>t.section===point.section && t.lap===lap);
      const runs = [];
      for (const lead of [null,near,far]) runs.push(await traverse(config,policy,replay,ticks,ep.offset,start,target,lead));
      const original = runs[0];
      assert.ok(original.finished && entry);
      const hits=ep.hits.filter(h=>h.time>original.begin && h.time<=original.endTime);
      assert.equal(original.collisions, hits.reduce((sum,h)=>sum+h.count,0));
      passages.push({ index, offset:ep.offset, lap, entryTime:entry.time, entrySpeed:rounded(entry.speed),
        hits:hits.map(h=>({time:h.time, speedBefore:rounded(ticks[h.time/16-1].speed)})),runs });
    }
  }
  const plan = [];
  for (const [index,point] of points.entries()) {
    const dev = passages.filter(p=>p.offset===0 && p.index===index);
    if (!dev.length) continue;
    const totals = [0,1,2].map(j=>({
      hits: dev.reduce((n,p)=>n+p.runs[j].collisions,0), time:dev.reduce((n,p)=>n+p.runs[j].duration,0),
      eligible:dev.every(p=>p.runs[j].finished && p.runs[j].collisions<=p.runs[0].collisions), j
    }));
    const choice = totals.filter(x=>x.eligible && x.hits<totals[0].hits).sort((a,b)=>a.hits-b.hits || a.time-b.time)[0];
    if (choice) plan.push({ index, meters:point.meters, lead:[null,near,far][choice.j] });
  }
  const races = [];
  for (const offset of [...new Set([...episodes.map(e=>e.offset),-0.3,0.3])].sort((a,b)=>a-b)) {
    const episode = episodes.find(e=>e.offset===offset);
    const original = await runRace(config,policy,offset,length,plan,{recordTrace:true,dir,checkpoint,archive:episode?.trace});
    if (episode) {
      assert.equal(original.time,episode.duration);
      assert.equal(original.collisions,episode.hits.reduce((n,h)=>n+h.count,0));
    }
    const adjusted = plan.length ? await runRace(config,policy,offset,length,plan,{intervene:true,recordTrace:true,dir,checkpoint}) : { ...original };
    const { trace:base, ...baseResult } = original, { trace:trial, ...trialResult } = adjusted;
    const race = { offset, newStart:!episode, original:baseResult, adjusted:trialResult };
    if (plan.length) {
      const sum = rows => rows.reduce((n,h)=>n+h.count,0);
      assert.equal(sum(base.hits),original.collisions);
      assert.equal(sum(trial.hits),adjusted.collisions);
      if (episode) assert.deepEqual(base.hits.map(h=>[h.time,h.count,h.lap,h.section]),episode.hits.map(h=>[h.time,h.count,h.lap,h.section]));
      assert.deepEqual(base.entries[0],trial.entries[0]);
      const locations = new Map([...base.hits,...trial.hits].map(h=>[h.lap+','+h.section,[h.lap,h.section]]));
      race.sections = [...locations.values()].sort((a,b)=>a[0]-b[0] || a[1]-b[1]).map(([lap,section])=>{
        const take = trace => ({
          hits:trace.hits.filter(h=>h.lap===lap && h.section===section),
          line:trace.lines.get(lap+','+section) || []
        });
        return { lap,section,original:take(base),adjusted:take(trial) };
      });
      race.entries = { original:base.entries, adjusted:trial.entries };
      const baseReplay = JSON.parse(gunzipSync(readFileSync(path.join(dir,'study-replays',base.hash+'.json.gz'))));
      race.exits = [];
      for (const [i,w] of base.windows.entries()) {
        const trialWindow = trial.windows[i];
        if (w.times.length<2 || w.times.length!==trialWindow.times.length ||
            w.times.length!==w.end-w.start+1) continue;
        const entry = {lap:w.lap,index:w.index,from:w.start,to:w.end,original:exitLane(base,w),adjusted:exitLane(trial,trialWindow)};
        if (i>0) {
          const isolated = await runRace(config,policy,offset,length,plan,{intervene:true,recordTrace:true,dir,checkpoint,
            onlyTrigger:{lap:w.lap,index:w.index},baseReplay});
          const own = isolated.trace.windows[i];
          if (own.times.length===w.times.length) entry.isolated = exitLane(isolated.trace,own);
        }
        race.exits.push(entry);
      }
    }
    races.push(race);
  }
  // Freeze the steering condition before evaluating these eight additional offsets.
  const steeringGate = [];
  if (plan.length) {
    const heldOut = [-0.35,-0.25,-0.15,-0.1,0.1,0.15,0.25,0.35];
    for (const offset of [...new Set([...races.map(r=>r.offset),...heldOut])].sort((a,b)=>a-b)) {
      const existing = races.find(r=>r.offset===offset);
      const original = existing?.original ?? await runRace(config,policy,offset,length,[]);
      const adjusted = existing?.adjusted ?? await runRace(config,policy,offset,length,plan,{intervene:true});
      const gated = await runRace(config,policy,offset,length,plan,{intervene:true,straightOnly:true});
      const summary = r=>({ completed:r.completed,time:r.time,collisions:r.collisions,pulses:r.pulses });
      if (!gated.pulses) assert.deepEqual(summary(gated),summary(original));
      if (gated.pulses===adjusted.pulses && adjusted.completed && adjusted.pulses===config.laps*plan.length)
        assert.deepEqual(summary(gated),summary(adjusted));
      steeringGate.push({offset,heldOut:!existing,original:summary(original),adjusted:summary(adjusted),gated:summary(gated)});
    }
  }
  const lapValidation = config.laps===2 && plan.length===1
    ? await validateLaps(config,policy,length,plan,dir,checkpoint,steeringGate.map(r=>r.offset)) : null;
  return { far, near, exit, pulseMs:pulseSteps*64, points, passages, plan, races, steeringGate,lapValidation };
}


// Midpoints of equal 5 cm bins in the previously assessed starting range.
async function validateLaps(config,policy,length,plan,dir,checkpoint,previousStarts) {
  const offsets = Array.from({length:16},(_,i)=>(2*i-15)/40);
  assert.ok(offsets.every(offset=>!previousStarts.includes(offset)));
  const [point] = plan, rows=[];
  for (const offset of offsets) {
    const row = { offset };
    for (const [key,lap] of [['original',0],['first',1],['second',2],['both',null]]) {
      const run = await runRace(config,policy,offset,length,plan,{intervene:lap!==0,
        onlyTrigger:lap ? {index:point.index,lap} : null, measure:true});
      const { trace, ...result } = run;
      row[key]={...result, laps:trace.measurements};
      if (result.completed) assert.equal(result.pulses,lap===null?2:Number(lap!==0));
    }
    for (const [a,b] of [['original','second'],['first','both']]) {
      // The arm pair follows exactly the same decisions until the second trigger.
      assert.deepEqual(row[a].laps[1].prefix,row[b].laps[1].prefix);
      assert.deepEqual(row[a].laps[0],row[b].laps[0]);
    }
    rows.push(row);
  }
  const examples=[];
  const difference = row=>row.second.collisions-row.original.collisions;
  for (const sign of [-1,1]) {
    const eligible = rows.filter(r=>r.original.completed && r.second.completed && r.both.completed && Math.sign(difference(r))===sign);
    eligible.sort((a,b)=>sign*(difference(b)-difference(a)) || Math.abs(a.offset)-Math.abs(b.offset) || a.offset-b.offset);
    const row=eligible[0];
    if (!row) continue;
    const exit={lap:2,index:point.index,from:-point.lead,to:125};
    let baseReplay;
    for (const [key,arm] of [['original','original'],['both','adjusted'],['second','isolated']]) {
      const run = await runRace(config,policy,row.offset,length,plan,{dir,checkpoint,recordTrace:true,intervene:key!=='original',
        onlyTrigger:key==='second'?{index:point.index,lap:2}:null,baseReplay:key==='second'?baseReplay:null});
      assert.equal(run.time,row[key].time);
      assert.equal(run.collisions,row[key].collisions);
      assert.equal(run.pulses,row[key].pulses);
      const window=run.trace.windows[1];
      assert.equal(window.times.length,exit.to-exit.from+1);
      const lane=exitLane(run.trace,window);
      for (const end of [50,125]) assert.equal(lane.hits.filter(h=>h.time<=window.times[end-exit.from])
        .reduce((n,h)=>n+h.count,0),row[key].laps[1]['until'+end]);
      exit[arm]=lane;
      if (key==='original') baseReplay=JSON.parse(gunzipSync(readFileSync(path.join(dir,'study-replays',lane.hash+'.json.gz'))));
    }
    examples.push({offset:row.offset,exits:[exit]});
  }
  return { index:point.index,from:-point.lead,ends:[50,125],rows,examples };
}

function exitLane(trace,window) {
  const begin=window.times[0], end=window.times.at(-1);
  const lane = {hash:trace.hash,arrivalTimes:window.times,
    hits:trace.hits.filter(h=>h.lap===window.lap && h.time>=begin && h.time<=end)};
  if (window.after && trace.finishTime!==undefined) {
    lane.finish = {arrivalTimes:window.after,time:trace.finishTime,hits:trace.hits.filter(h=>h.time>end)};
  }
  return lane;
}

async function runRace(config,policy,offset,length,plan,{intervene=false,recordTrace=false,straightOnly=false,dir,archive,onlyTrigger,baseReplay,checkpoint,measure=false}={}) {
  const capture = recordTrace && plan.length>0;
  const env = capture ? await createRecordedEnvironment(config) : await KartEnvironment.create(config);
  let obs = env.reset(offset), pending = 0, remaining = 0, changed = 0, pulses = 0;
  const triggers = Array.from({length:config.laps},(_,lap)=>plan.map(p=>({
    lap:lap+1, index:p.index, meters:lap*length+p.meters-p.lead
  }))).flat().sort((a,b)=>a.meters-b.meters);
  const trace = { entries:[], hits:[], lines:new Map(), windows:[] }, overrides = [];
  if (measure) {
    trace.measurements = triggers.map(()=>({ until50:null,until125:null,prefix:null }));
    const record = env.recordPose.bind(env);
    let index=0, entryCount, previous=env.vehicle.runtime.resultCrashCount;
    env.recordPose = () => {
      record();
      const trigger = triggers[index];
      if (!trigger) return;
      const count = env.vehicle.runtime.resultCrashCount, distance = env.courseProgress();
      const origin = trigger.meters+plan[0].lead, sample=trace.measurements[index];
      if (entryCount===undefined && distance>=trigger.meters) entryCount=previous;
      if (entryCount!==undefined) {
        if (sample.until50===null && distance>=origin+50) sample.until50=count-entryCount;
        if (distance>=origin+125) {
          sample.until125=count-entryCount;
          entryCount=undefined; index++;
        }
      }
      previous=count;
    };
  }
  let suggested;
  if (capture) for (const {lap,index,meters} of triggers) {
    const p = plan.find(p=>p.index===index);
    trace.windows.push({lap,index,origin:meters+p.lead,start:-p.lead,end:125,times:[],
      ...(lap===config.laps && {after:[]})});
  }
  if (plan.length && recordTrace) {
    const record = env.recordPose.bind(env);
    let crashes = env.vehicle.runtime.resultCrashCount, previousSpeed = env.vehicle.displaySpeedKmh(), previousKey;
    env.recordPose = () => {
      record();
      const route = env.world.getRouteState(env.vehicle), key = route.lap+','+route.section;
      const speed = env.vehicle.displaySpeedKmh(), total = env.vehicle.runtime.resultCrashCount;
      const progress = env.courseProgress();
      for (const w of trace.windows) {
        if (w.lap!==route.lap) continue;
        while (w.start+w.times.length<=w.end && progress>=w.origin+w.start+w.times.length)
          w.times.push(env.elapsed);
        if (w.after) {
          // Keep first arrivals at integer markers strictly before the finish gate.
          const lastMarker=Math.ceil(length*config.laps-w.origin)-1;
          const reached=Math.min(lastMarker,Math.floor(progress-w.origin));
          while (w.end+1+w.after.length<=reached) w.after.push(env.elapsed);
        }
      }
      if (env.elapsed%64===0 || key!==previousKey || total>crashes) {
        const {x,z} = env.vehicle.body.position;
        const sample = [rounded(x),rounded(z),env.elapsed,rounded(progress-(route.lap-1)*length),rounded(speed)];
        if (!trace.lines.has(key)) trace.lines.set(key,[]);
        trace.lines.get(key).push(sample);
        if (total>crashes) trace.hits.push({lap:route.lap,section:route.section,count:total-crashes,
          time:env.elapsed,meters:sample[3],action:env.lastAction,suggested,speedBefore:rounded(previousSpeed),point:sample.slice(0,2)});
      }
      previousSpeed = speed; crashes = total; previousKey = key;
    };
  }
  function chooseInput(action) {
    const trigger = triggers[pending];
    if (trigger && env.courseProgress()>=trigger.meters) {
      const {x,z} = env.vehicle.body.position;
      if (measure) trace.measurements[pending].prefix = createHash('sha256').update(JSON.stringify(env.poses)).digest('hex');
      if (recordTrace) trace.entries.push({ lap:trigger.lap,index:trigger.index,time:env.elapsed,point:[rounded(x),rounded(z)],
        speed:rounded(env.vehicle.displaySpeedKmh()), deviation:env.reference ? rounded(env.reference.current.deviation) : null, action });
      if (intervene && (!onlyTrigger || trigger.lap===onlyTrigger.lap && trigger.index===onlyTrigger.index) && (!straightOnly || EX_ACTIONS[action].steer===0)) {
        if (baseReplay) assert.equal(JSON.stringify(env.poses),JSON.stringify(baseReplay.poses.slice(0,env.poses.length)));
        remaining = pulseSteps;
        pulses++;
      }
      pending++;
    }
    let selected = action;
    if (remaining>0) {
      selected = EX_ACTIONS.findIndex(a=>a.reverse && a.steer===EX_ACTIONS[action].steer);
      assert.ok(selected>=0);
      if (selected!==action) changed++;
      remaining--;
    }
    suggested = action;
    if (capture && selected!==action) overrides.push([env.elapsed,action]);
    return selected;
  }
  while (!env.done) {
    if (capture) obs = env.drive(policy,obs,true,checkpoint.steps,checkpoint.iteration,chooseInput).transition.observation;
    else obs = env.step(chooseInput(policy.predict(obs,true).action)).observation;
  }
  if (baseReplay && env.result().completed) assert.equal(pulses,1);
  if (capture) {
    if (env.result().completed) trace.finishTime=env.elapsed;
    if (archive) {
      const saved = JSON.parse(gunzipSync(readFileSync(path.join(dir,'study-replays',archive+'.json.gz'))));
      assert.equal(JSON.stringify(env.poses),JSON.stringify(saved.poses));
      trace.hash = archive;
    } else {
      const replay = env.replay();
      replay.brakeOverrides = overrides;
      let total = 0;
      replay.countedImpacts = trace.hits.map(h=>({timeMs:h.time,total:total+=h.count}));
      trace.hash = archiveReplay(dir,replay);
    }
  }
  return { completed:env.result().completed, time:env.elapsed, collisions:env.result().collisions,
    pulses, changed, trace };
}

export function archiveReplay(dir,replay) {
  const bytes = gzipSync(JSON.stringify(replay));
  const hash = createHash('sha256').update(bytes).digest('hex');
  const folder = path.join(dir,'study-replays');
  mkdirSync(folder,{recursive:true,mode:0o700});
  const tmp = path.join(folder,randomUUID()+'.tmp');
  writeFileSync(tmp,bytes,{mode:0o600});
  renameSync(tmp,path.join(folder,hash+'.json.gz'));
  return hash;
}
