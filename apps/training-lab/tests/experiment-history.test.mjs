import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { experimentFile, experimentHistory } from '../src/experiment-history.mjs';
import { keyMaskAt } from '../public/controls.js';

test('history combines owned tasks and archives with the local experiment records, filtered before pagination', async t => {
  const root=await mkdtemp(path.join(os.tmpdir(),'kart-history-test-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const data=path.join(root,'data'), results=path.join(root,'results');
  async function save(file,value) {
    await mkdir(path.dirname(file),{recursive:true}); await writeFile(file,JSON.stringify(value));
  }
  const config={trackId:'village_R01',laps:2,totalSteps:1000}, id='1234567890abcdefabcd';
  await save(path.join(data,'archives/old/past/task.json'),{id:'past',name:'Previous tasks',config,status:'paused',bestMs:142000});
  await save(path.join(results,'highway-evolution/live/verified/standings.json'),{champion:{id,centralMs:123168},seen:[id]});
  await save(path.join(data,'highway-evolution',id,'report.json'),{id,row:{timeMs:123168,offset:0,collisions:0}});
  await save(path.join(results,'standalone/report.json'),{config});
  await save(path.join(results,'clearance-imitation-test/evaluation/report.json'),
    {config:{trackId:'forest_R02',laps:2},count:3,completed:3,medianMs:195000});
  await save(path.join(results,'clearance-imitation-test/lab-task.json'),{id:'ppo2',name:'Dedicated model'});
  const api=experimentHistory(results),opts={data,project:true,bend:{history:[]},tasks:Array.from({length:30},(_,i)=>({id:'ppo'+i,name:'Test '+i,status:i===3?'running':'completed',config}))};
  const page=q=>api({...opts,query:new URLSearchParams(q)});
  const a=await page(''),b=await page('page=2');
  assert.equal(a.rows[0].ms,123168); assert.match(a.rows[0].replay,/drive\.html\?evolution=/);
  assert.equal(a.total,a.rows.length+b.rows.length);
  assert.equal((await page('kind=PPO')).matched,30);
  assert.equal((await page('q=Previous')).matched,1);
  const personal=await api({...opts,project:false,query:new URLSearchParams()});
  assert.equal(personal.total,32);
  assert.equal(personal.overview.officialMs,null);
  assert.deepEqual(a.overview,{active:1,methods:3,officialMs:123168});
  assert.deepEqual((await page('method=ppo&track=forest_R02')).overview,a.overview);
  assert.equal(personal.methods.find(m=>m.id==='imitation').count,0);
  const filtered=await page('method=imitation');
  assert.equal(filtered.matched,2);
  assert.deepEqual(filtered.methods,a.methods);
  assert.deepEqual(b.methods,a.methods);
  const example=filtered.methods.find(m=>m.id==='imitation').example;
  assert.deepEqual([example.ms,example.track,example.laps,example.progress],[195000,'forest_R02',2,'3 / 3 races completed']);
  assert.equal((await page('method=ppo')).matched,30);
  assert.equal(a.methods.find(m=>m.id==='evolution').example.metric,'Official · Center two laps');
  assert.equal(await experimentFile(data,false,'results/standalone/report.json',results),null);
  assert.equal(await experimentFile(data,true,'results/../data/task.json',results),null);
  await symlink(path.join(data,'archives/old/past/task.json'),path.join(results,'link.json'));
  assert.equal(await experimentFile(data,true,'results/link.json',results),null);
  assert.equal((await experimentFile(data,true,'results/standalone',results)).children[0].name,'report.json');
  assert.ok((await experimentFile(data,false,'archives/old/past/task.json',results)).file);
});

test('race times sort globally across pages and within filters, with missing results last', async t => {
  const data=await mkdtemp(path.join(os.tmpdir(),'kart-ranking-'));
  t.after(()=>rm(data,{recursive:true,force:true}));
  const tasks=Array.from({length:30},(_,i)=>({
    id:'task-'+i, name:'Training '+i, config:{trackId:i%2?'forest_R02':'village_R01'},
    bestMs:150000-i*100, status:'completed', updatedAt:new Date(Date.UTC(2026,0,1,0,30-i)).toISOString(),
  }));
  tasks.push({id:'waiting',name:'In progress',config:{trackId:'forest_R02'},status:'running',bestMs:null});
  const api=experimentHistory(data);
  const page=q=>api({data,project:false,tasks,bend:{history:[]},query:new URLSearchParams(q)});
  const first=await page(''), second=await page('page=2');
  const ordered=[...first.rows,...second.rows];
  assert.deepEqual(ordered.slice(0,-1).map(r=>r.ms),tasks.slice(0,30).map(t=>t.bestMs).reverse());
  assert.equal(ordered.at(-1).taskId,'waiting');
  const filtered=await page('track=forest_R02&method=ppo');
  assert.deepEqual(filtered.rows.map(r=>r.taskId),ordered.filter(r=>r.track==='forest_R02').map(r=>r.taskId));
  const recent=await page('sort=recent');
  assert.equal(recent.sort,'recent');
  assert.deepEqual(recent.rows.map(r=>r.taskId),tasks.slice(0,25).map(t=>t.id));
});

test('on-screen keys use the held mask or the executed PPO action at the simulation timestamp',()=>{
  const human={signature:{action:'human-keymask-v5'},controls:{samples:[[0,16,5],[16,48,17]],exceedAttempts:[{timeMs:16}]}};
  assert.equal(keyMaskAt(human,15),5);assert.equal(keyMaskAt(human,16),81);
  assert.equal(keyMaskAt(human,32),17);assert.equal(keyMaskAt(human,48),0);
  const policy={controls:{samples:[[20,36,0]],definitions:[{forward:1,keySteer:1,steer:-1,boost:true}]}};
  assert.equal(keyMaskAt(policy,19),0);assert.equal(keyMaskAt(policy,20),41);
  assert.equal(keyMaskAt({},20),null);
  assert.equal(keyMaskAt({signature:{action:'kart-12-v1'},frames:[[0,0,0,0,0,3]]},0),25);
});

test('i5gs history ranks completed races, associates the exact replay and exposes round reviews', async t => {
  const root=await mkdtemp(path.join(os.tmpdir(),'kart-i5gs-history-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const results=path.join(root,'results');
  const save=async (file,value)=>{
    const full=path.join(results,'i5gs',file);
    await mkdir(path.dirname(full),{recursive:true});
    await writeFile(full,JSON.stringify(value));
  };
  const race={timeMs:129616,completed:true,collisions:0,offset:0.08913};
  const incomplete={...race,timeMs:3000,completed:false};
  const signature={trackId:'village_R01',laps:2};
  const replay={format:'kart-ai-replay-v1',signature,result:race,controls:{startOffset:race.offset}};
  const study='corner-studies/bridge/record-bridge-joint-after/';
  await save(study+'0-0.json',{v:{name:'K24'},rows:[incomplete,race]});
  await save(study+'replay.json',replay);
  await save(study+'control.json',{name:'control',rows:[{...race,offset:0,timeMs:129888}]});
  await save(study+'protocol.json',{offsets:[0,.1]});
  await save('rounds/12/comparison.json',{candidates:[
    {adopted:false,rows:[{...race,timeMs:130000}]},{adopted:false,rows:[{...race,timeMs:131200}]}
  ]});
  await save('reference-reviews/12.json',{round:12});
  const api=experimentHistory(results);
  const page=(q,project=true)=>api({data:root,project,tasks:[],bend:{history:[]},query:new URLSearchParams(q)});
  const filtered=await page('q=2:09.616');
  assert.equal(filtered.matched,1);
  const [row]=filtered.rows;
  assert.deepEqual([row.ms,row.offset,row.hits,row.progress],[129616,race.offset,0,'1 / 2 races completed']);
  assert.equal(new URL(row.replay,'http://localhost').searchParams.get('experiment'),'results/i5gs/'+study+'replay.json');
  const recordings=await page('kind=Replay&q=2:09.616');
  assert.deepEqual(recordings.rows,[row]);
  assert.equal((await page('kind=Per-corner experiment')).matched,2);
  const round=(await page('kind=Cross-start re-test')).rows[0];
  assert.equal(round.ms,130000);
  assert.match(round.review,/reference-reviews%2F12.json/);
  assert.equal((await page('q=record-bridge-joint-after',false)).matched,0);
});

test('i5gs history discovers teacher-v2 native reconstructions and neural teachers with 3D replay links', async t => {
  const root=await mkdtemp(path.join(os.tmpdir(),'kart-i5gs-v2-history-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const results=path.join(root,'results');
  const save=async (file,value)=>{
    const full=path.join(results,'i5gs',file);
    await mkdir(path.dirname(full),{recursive:true});
    await writeFile(full,JSON.stringify(value));
  };
  await save('teacher-v2/bend1-pet800.json',{
    profile:'pet800',endStation:405,
    fidelity:{timeMs:6163.6,timeRatioPct:94.72,crashes:0,exitKph:275.9,exitStock:1,slipCorr:0.745,posRmse:4.13,nitroAlign:0.985},
  });
  await save('teacher-v2/bend1-pet800.replay.json',{format:'kart-ai-replay-v1',signature:{trackId:'village_R01',laps:2}});
  await save('teacher-v2/neural-bend12-pet800/report.json',{
    profile:'pet800',endStation:730,
    centerFidelity:{timeMs:10058.2,timeRatioPct:95.9,crashes:0,slipCorr:0.885,posRmse:3.91,nitroAlign:0.991},
    holdoutEval:{clean:25,total:25,cleanRatePct:100},
  });
  await save('teacher-v2/neural-bend12-pet800/center-autonomous.replay.json',{format:'kart-ai-replay-v1',signature:{trackId:'village_R01',laps:2}});
  const api=experimentHistory(results);
  const res=await api({data:root,project:true,tasks:[],bend:{history:[]},query:new URLSearchParams()});
  const bend1=res.rows.find(r=>r.key==='i5gs/teacher-v2/bend1-pet800.json');
  const neural=res.rows.find(r=>r.key==='i5gs/teacher-v2/neural-bend12-pet800/report.json');
  assert.ok(bend1 && neural);
  assert.equal(bend1.ms,6164);
  assert.equal(new URL(bend1.replay,'http://localhost').searchParams.get('experiment'),'results/i5gs/teacher-v2/bend1-pet800.replay.json');
  assert.equal(neural.ms,10058);
  assert.equal(neural.status,'Accepted.');
  assert.equal(new URL(neural.replay,'http://localhost').searchParams.get('experiment'),'results/i5gs/teacher-v2/neural-bend12-pet800/center-autonomous.replay.json');

  await save('teacher-v2/full-2laps-finish-pet800.json',{
    profile:'pet800',endStation:7543.1,
    fidelity:{finished:true,timeMs:103810.1,timeRatioPct:91.46,crashes:0,exitKph:283.3,exitStock:0,slipCorr:0.874,posRmse:4.52,nitroAlign:0.791},
  });
  const api2=experimentHistory(results);
  const allRes=await api2({data:root,project:true,tasks:[],bend:{history:[]},query:new URLSearchParams()});
  // Completed full-race records rank first by fastest time, ahead of shorter partial segments
  assert.equal(allRes.rows[0].key,'i5gs/teacher-v2/full-2laps-finish-pet800.json');
  assert.equal(allRes.rows[0].completed,true);
  assert.equal(allRes.counts.completed,1);
  assert.equal(allRes.counts.incomplete,3);
  const completedOnly=await api2({data:root,project:true,tasks:[],bend:{history:[]},query:new URLSearchParams('status=completed')});
  assert.equal(completedOnly.matched,1);
  assert.equal(completedOnly.rows[0].key,'i5gs/teacher-v2/full-2laps-finish-pet800.json');
  const incompleteOnly=await api2({data:root,project:true,tasks:[],bend:{history:[]},query:new URLSearchParams('status=incomplete')});
  assert.equal(incompleteOnly.matched,3);
  assert.equal(incompleteOnly.rows[0].key,'i5gs/teacher-v2/neural-bend12-pet800/report.json');
});
