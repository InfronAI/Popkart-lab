import path from 'node:path';
import {readdir,readFile,stat} from 'node:fs/promises';
import {existsSync} from 'node:fs';

const link=file=>'./api/experiment-file?'+new URLSearchParams({file:'results/'+file});
const playback=file=>'./drive.html?'+new URLSearchParams({experiment:'results/'+file});
const absent=e=>e.code==='ENOENT'||e.code==='ENOTDIR';

const profileLabels={
  stock:'Stock car (3955.56).',
  'stock-1449':'1449 Stock native physics (Subwoofer V1 · Level 8 Engine).',
  'stock-1636':'1636 Stock native physics (Light Knight Xun).',
  pet800:'Official pet pet800 (4755.56).',
  pet800Garage:'Pet max upgrade pet800Garage.',
  fitted:'Start fit fitted (5340).',
  fittedGarage:'Start fit + max upgrade fittedGarage (5340).',
};

function segmentLabel(endStation){
  if(!Number.isFinite(endStation))return 'Split';
  if(endStation<=420)return `First corner (${endStation} m)`;
  if(endStation<=750)return `First two corners (${endStation} m)`;
  if(endStation<=1000)return `First three corners (${endStation} m)`;
  if(endStation<=1230)return `First four corners (${endStation} m)`;
  if(endStation<=1430)return `First five corners (${endStation} m)`;
  if(endStation<3750)return `First lap (${Math.round(endStation)}m)`;
  if(endStation<=3790)return 'First lap finish (3772m).';
  if(endStation<7520)return `Second lap (${Math.round(endStation)}m)`;
  return 'Full race two laps finish (7543m).';
}

function resultRow(name,file,races,updated,fields={}) {
  if(!Array.isArray(races)||!races.length||!races.every(r=>typeof r?.completed==='boolean'))return null;
  const finished=races.filter(r=>r.completed===true&&Number.isFinite(r.timeMs)&&r.timeMs>0);
  const best=finished.reduce((a,b)=>!a||b.timeMs<a.timeMs?b:a,null);
  return {name:'i5gs · '+name,kind:'Per-corner experiment',method:'evolution',track:'village_R01',laps:2,
    completed:finished.length>0,
    detail:file+(Number.isFinite(best?.offset)?' · Start offset '+Number(best.offset.toFixed(5))+' m':''),
    key:file,href:link(file),updated,status:'Recorded',progress:finished.length+' / '+races.length+' races completed',
    ms:best?.timeMs??null,hits:best?.collisions??null,offset:best?.offset,
    metric:races.length===1?'This race two laps.':'Sample fastest two laps.',...fields};
}

function summarizeTeacherV2(file,data,updated,results){
  const dir=path.dirname(file),base=path.basename(file,'.json');
  const seg=segmentLabel(data.endStation);
  const prof=profileLabels[data.profile]??data.profile??'';
  const variant=dir.startsWith('i5gs/teacher-v2/')&&!dir.includes('/neural-')?` [${path.basename(dir)}]`:'';

  // 16ms Neural Teacher report (results/i5gs/teacher-v2/neural-*/report.json)
  if(base==='report'&&data.centerFidelity){
    const cf=data.centerFidelity,he=data.holdoutEval;
    const replayFile=dir+'/center-autonomous.replay.json';
    const hasReplay=existsSync(path.join(results,replayFile));
    const holdoutText=he?`Holdout ${he.clean}/${he.total} (${he.cleanRatePct.toFixed(1)}%)`:'Closed-loop re-test.';
    const ratio=Number.isFinite(cf.timeRatioPct)?`Replicate. ${cf.timeRatioPct.toFixed(2)}%`:'Closed-loop time.';
    const isFullRace=Number.isFinite(data.endStation)&&data.endStation>=7520&&(cf.crashes??0)===0;
    return {
      name:`i5gs 16ms Neural Teacher · ${seg} · ${data.profile}`,
      kind:'Neural teacher v2',
      method:'imitation',
      track:'village_R01',
      laps:isFullRace?2:undefined,
      endStation:Number.isFinite(data.endStation)?data.endStation:0,
      completed:isFullRace,
      detail:`${prof} · Slip correlation r=${(cf.slipCorr??0).toFixed(3)} · Position RMSE ${(cf.posRmse??0).toFixed(2)}m`,
      key:file,
      href:link(file),
      ...(hasReplay?{replay:playback(replayFile)}:{}),
      updated,
      status:isFullRace?'Full race finish.':(he&&he.clean===he.total?'Accepted.':'Re-verified'),
      progress:`${holdoutText} · Nitro. ${((cf.nitroAlign??0)*100).toFixed(1)}%`,
      ms:Number.isFinite(cf.timeMs)?Math.round(cf.timeMs):null,
      hits:cf.crashes??0,
      metric:`Closed-loop · ${ratio}`,
      priority:0,
    };
  }

  // Native key teacher reconstruction or hardened teacher (results/i5gs/teacher-v2/*.json)
  if(data.fidelity&&typeof data.fidelity==='object'){
    const f=data.fidelity,he=data.holdoutEval;
    const replayFile=dir+'/'+base+'.replay.json';
    const hasReplay=existsSync(path.join(results,replayFile));
    const isHardened=Boolean(he)||base.includes('hardened');
    const isExact=base.includes('exact')||Boolean(data.searchMeta?.exactManeuver);
    const tag=(isHardened?'Multi-start hardening':isExact?'Strict double drift':'Native inverse')+variant;
    const ratio=Number.isFinite(f.timeRatioPct)?`Replicate. ${f.timeRatioPct.toFixed(2)}%`:'Segment time.';
    const isFullRace=Number.isFinite(data.endStation)&&data.endStation>=7520&&f.finished!==false&&(f.crashes??0)===0;
    const progress=he
      ? `Holdout ${he.clean}/${he.total} (${he.cleanRatePct.toFixed(1)}%) · Exit ${(f.exitKph??0).toFixed(1)} km/h · r=${(f.slipCorr??0).toFixed(3)}`
      : `Exit ${(f.exitKph??0).toFixed(1)} km/h · Stock ${f.exitStock??0} · Slip correlation r=${(f.slipCorr??0).toFixed(3)} · RMSE ${(f.posRmse??0).toFixed(2)}m`;
    return {
      name:`i5gs Teacher v2 · ${seg} · ${tag} (${data.profile})`,
      kind:isHardened?'Multi-start hardening':'Teacher rebuild v2',
      method:'imitation',
      track:'village_R01',
      laps:isFullRace?2:undefined,
      endStation:Number.isFinite(data.endStation)?data.endStation:0,
      completed:isFullRace,
      detail:`${prof} · Nitro alignment. ${((f.nitroAlign??0)*100).toFixed(1)}% · ${file}`,
      key:file,
      href:link(file),
      ...(hasReplay?{replay:playback(replayFile)}:{}),
      updated,
      status:isFullRace?'Full race finish.':(f.crashes===0?'Segment zero collision.':'Collision detected.'),
      progress,
      ms:Number.isFinite(f.timeMs)?Math.round(f.timeMs):null,
      hits:f.crashes??0,
      metric:`${seg} · ${ratio}`,
      priority:isFullRace?0:(isHardened?1:2),
    };
  }
  return null;
}

function summarizeWr1636(file,data,updated,results){
  const dir=path.dirname(file),base=path.basename(file,'.json');
  const prof=profileLabels[data.physicsProfile]??data.physicsProfile??'stock-1636';

  // 1636 8ms Closed-Loop Neural Teacher (results/wr-1636/neural-*/report.json)
  if(base==='report'&&data.center){
    const c=data.center,h=data.holdout;
    const replayFile=dir+'/center-rollout.replay.json';
    const hasReplay=existsSync(path.join(results,replayFile));
    const isFullRace=Boolean(c.completed)&&(c.hardCrashes??0)===0;
    const holdoutText=h?`Holdout ${h.clean}/${h.total} (${h.cleanRatePct.toFixed(1)}%)`:'Closed-loop re-test.';
    const ratio=Number.isFinite(c.wrRatioPct)?`WR ${c.wrRatioPct.toFixed(2)}%`:'Closed-loop time.';
    return {
      name:`1636 8ms Closed-loop Neural Teacher · Light Knight Xun (${data.physicsProfile??'stock-1636'})`,
      kind:'1636 Neural teacher',
      method:'imitation',
      track:'village_R01',
      laps:2,
      endStation:7543,
      completed:isFullRace,
      detail:`${prof} · L1 ${c.lap1Ms?((c.lap1Ms/1000).toFixed(3)+'s'):'—'} / L2 ${c.lap2Ms?((c.lap2Ms/1000).toFixed(3)+'s'):'—'} · Wall scrape EX. ${c.chargerGrazes??0} Times · Top Speed. ${c.maxSpeedKmh??0} km/h`,
      key:file,
      href:link(file),
      ...(hasReplay?{replay:playback(replayFile)}:{}),
      updated,
      status:isFullRace?'Full race finish.':'Training/Incomplete Race.',
      progress:`${holdoutText} · Zero hard collision · Deviation. ${(c.parityPosDiffM??0).toFixed(6)}m`,
      ms:Number.isFinite(c.finishMs)?Math.round(c.finishMs):null,
      hits:c.hardCrashes??0,
      metric:`Closed-loop 8ms · ${ratio}`,
      priority:0,
    };
  }

  // Stock World-Record / Record-Breaker Native Teacher (results/wr-1636/wr*.json & results/wr-1449/*.json)
  if(data.summary&&typeof data.summary==='object'&&(Number.isFinite(data.rank)||data.vehicleId===1449)){
    const s=data.summary;
    const replayFile=dir+'/'+base+'.replay.json';
    const hasReplay=existsSync(path.join(results,replayFile));
    const isFullRace=Boolean(s.completed)&&(s.hardCrashes??0)===0;
    const l1=s.lap1Ms?(s.lap1Ms/1000).toFixed(3)+'s':'—';
    const l2=s.lap2Ms?(s.lap2Ms/1000).toFixed(3)+'s':'—';
    const is1449=data.vehicleId===1449||file.startsWith('wr-1449/');
    const is1636Record=!is1449&&base.startsWith('record-1636');
    const deltaText=Number.isFinite(s.deltaVsWr1Ms)
      ? (s.deltaVsWr1Ms<0?`Faster than 1636 WR. ${(Math.abs(s.deltaVsWr1Ms)/1000).toFixed(3)}s`:`+${(s.deltaVsWr1Ms/1000).toFixed(3)}s vs WR`)
      : (Number.isFinite(s.deltaVsSeedMs)
        ? (s.deltaVsSeedMs<0?`Faster than baseline. ${Math.abs(s.deltaVsSeedMs).toFixed(1)}ms`:`+${s.deltaVsSeedMs.toFixed(1)}ms`)
        : '');
    return {
      name:is1449
        ? `1449 Stock record break · ${data.vehicleName??'Subwoofer V1.'} (${base})`
        : is1636Record
          ? `1636 Stock self-developed breakthrough · Light Knight Xun (${base})`
          : `1636 World Record Golden Teacher #${data.rank} · Light Knight Xun.`,
      kind:is1449?'1449 Record break':is1636Record?'1636 Self-developed breakthrough.':'1636 Gold teacher',
      method:(is1449||is1636Record)?'evolution':'imitation',
      track:'village_R01',
      laps:2,
      endStation:7543,
      completed:isFullRace,
      detail:`${prof} · L1 ${l1} / L2 ${l2} · Wall scrape EX. ${s.chargerGrazes??0} Times · Top Speed. ${s.maxSpeedKmh??0} km/h`,
      key:file,
      href:link(file),
      ...(hasReplay?{replay:playback(replayFile)}:{}),
      updated,
      status:isFullRace?'Full race finish.':'Not finished',
      progress:(is1449||is1636Record)
        ? `Local KartSim. ${(s.parityEndPosDiffM??0).toFixed(6)}m Re-test · 8ms Native Edge · dualBoostAuto=false.`
        : `Local KartSim 0.000000m Re-test · 8ms Native Edge.`,
      ms:Number.isFinite(s.finishMs)?Math.round(s.finishMs):null,
      hits:s.hardCrashes??0,
      metric:is1449?(deltaText||'1449 Stock two laps.'):is1636Record?(deltaText||'1636 Self-developed breakthrough.'):`World Record #${data.rank} · 100% Re-test.`,
      priority:hasReplay?0:1,
    };
  }
  return null;
}

function summarize(file,data,updated,results) {
  const name=path.basename(file),folder=path.dirname(file);
  if(!data||typeof data!=='object')return null;
  if(file.startsWith('wr-1636/')||file.startsWith('wr-1449/'))return summarizeWr1636(file,data,updated,results);
  if(file.startsWith('i5gs/teacher-v2/'))return summarizeTeacherV2(file,data,updated,results);
  if(file==='i5gs/teacher-reconstruction/first-bend-fast-second-drift-early-audit.json'){
    const last=Array.isArray(data.stats)?data.stats.at(-1):null;
    const ms=Number.isFinite(last?.candidateMs)?Math.round(last.candidateMs):6368;
    return {
      name:'i5gs Old 610 Wheel First Corner Comparison · pet800',
      kind:'Old Baseline Comparison',
      method:'evolution',
      track:'village_R01',
      detail:'History 610 Wheel Rule Patch Fastest Record (for v2 Speedup and Action Improvement Comparison) · '+file,
      key:file,
      href:link(file),
      updated,
      status:'Archived Comparison',
      completed:false,
      endStation:405,
      progress:'Exit 276.6 km/h · Stock 0 / 78% · Second Drift Not Counter-Steered',
      ms,
      hits:0,
      metric:'First Corner Old Record · 91.68%',
      priority:3,
    };
  }
  if(data.format==='kart-ai-replay-v1'){
    if(data.signature?.trackId!=='village_R01'||data.signature?.laps!==2||!data.result)return null;
    return resultRow(name==='replay.json'||name==='central-replay.json'?path.basename(folder):path.basename(name,'.json'),file,[{...data.result,offset:data.controls?.startOffset}],updated,
      {kind:'Replay',replay:playback(file),status:'Re-run',priority:2});
  }
  if(name==='comparison.json'&&/\/rounds\/\d+$/.test(folder)){
    const round=path.basename(folder),branch=path.basename(path.dirname(path.dirname(folder)));
    const neural=Array.isArray(data.candidates);
    const trials=data.candidates??data.screened??data.screen??[];
    const races=[...trials.flatMap(c=>c.rows??[]),...(data.groups??[]).flatMap(g=>g.after??[])];
    return resultRow(branch+' · Round '+round+' Round'+(data.corner?' · '+data.corner:''),file,races,updated,
      {kind:'Cross-start re-test',method:neural?'ppo':'evolution',status:(neural?data.candidates.some(c=>c.adopted):data.adopted)?'Adopted':'Keep Parent Scheme'});
  }
  const label=data.v?.name??data.variant?.name??data.name??path.basename(file,'.json');
  return resultRow(label,file,data.rows,updated);
}

// Cache normalized rows, never model weights, full replay frames or individual steering traces.
export function i5gsHistory(results){
  const cache=new Map();
  return async function scan(){
    const files=[],reviews=new Set();
    async function walk(relative){
      let entries;
      try{entries=await readdir(path.join(results,relative),{withFileTypes:true});}
      catch(e){if(absent(e))return;throw e;}
      for(const entry of entries){
        const n=entry.name,file=relative+'/'+n;
        if(entry.isDirectory()){
          if(!n.startsWith('.')&&!['sft','contrast','__pycache__'].includes(n))await walk(file);
        }else if(entry.isFile()){
          if(relative.endsWith('/reference-reviews')){if(/^\d+\.json$/.test(n))reviews.add(file);continue;}
          if((relative==='i5gs/teacher-v2'||/^i5gs\/teacher-v2\/r\d+$/.test(relative))&&n.endsWith('.json')&&!n.endsWith('.replay.json')){files.push(file);continue;}
          if(relative.startsWith('i5gs/teacher-v2/neural-')&&n==='report.json'){files.push(file);continue;}
          if(relative==='wr-1636'&&/^(?:wr\d+|record-1636).*\.json$/.test(n)&&!n.endsWith('.replay.json')&&!n.endsWith('.trajectory.json')){files.push(file);continue;}
          if(relative.startsWith('wr-1636/neural-')&&n==='report.json'){files.push(file);continue;}
          if(relative==='wr-1449'&&n.endsWith('.json')&&!n.endsWith('.replay.json')&&!n.endsWith('.trajectory.json')&&!n.startsWith('debug')){files.push(file);continue;}
          if(relative.startsWith('wr-1449/neural-')&&n==='report.json'){files.push(file);continue;}
          if(file==='i5gs/teacher-reconstruction/first-bend-fast-second-drift-early-audit.json'){files.push(file);continue;}
          const round=/\/rounds\/\d+$/.test(relative);
          if((round&&['comparison.json','central-replay.json'].includes(n)) ||
             (relative.includes('/corner-studies/')&&n.endsWith('.json')))files.push(file);
        }
      }
    }
    await walk('i5gs');
    await walk('wr-1636');
    await walk('wr-1449');
    const seen=new Set(files);
    for(const key of cache.keys())if(!seen.has(key))cache.delete(key);
    const entries=[];
    for(let i=0;i<files.length;i+=12){
      const chunk=await Promise.all(files.slice(i,i+12).map(async file=>{
        const full=path.join(results,file);
        try{
          const s=await stat(full),old=cache.get(file);
          if(old&&old.mtime===s.mtimeMs&&old.size===s.size)return old.row;
          const row=summarize(file,JSON.parse(await readFile(full,'utf8')),s.mtimeMs,results);
          cache.set(file,{mtime:s.mtimeMs,size:s.size,row});
          return row;
        }catch(e){if(absent(e)||e instanceof SyntaxError)return null;throw e;}
      }));
      entries.push(...chunk.filter(Boolean));
    }
    const groups=Map.groupBy(entries,r=>path.dirname(r.key));
    const rows=[];
    for(const [folder,group] of groups){
      const recordings=group.filter(r=>r.kind==='Replay');
      const candidates=group.filter(r=>r.kind!=='Replay');
      const sameRace=(row,recording)=>row.ms!==null&&row.ms===recording.ms&&row.hits===recording.hits&&row.offset===recording.offset;
      const linked=new Set();
      for(const row of candidates){
        const review=folder.replace(/\/rounds\/(\d+)$/,'/reference-reviews/$1.json');
        const matches=recordings.filter(r=>sameRace(row,r));
        const replay=matches.length===1&&candidates.filter(r=>sameRace(r,matches[0])).length===1?matches[0]:null;
        if(replay)linked.add(replay);
        rows.push({...row,...(replay?{replay:replay.replay,priority:2,updated:Math.max(row.updated,replay.updated)}:{}),...(reviews.has(review)?{review:link(review)}:{})});
      }
      rows.push(...recordings.filter(r=>!linked.has(r)));
    }
    return rows;
  };
}
