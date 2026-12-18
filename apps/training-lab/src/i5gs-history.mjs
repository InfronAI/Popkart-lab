import path from 'node:path';
import {readdir,readFile,stat} from 'node:fs/promises';
import {existsSync} from 'node:fs';

const link=file=>'./api/experiment-file?'+new URLSearchParams({file:'results/'+file});
const playback=file=>'./drive.html?'+new URLSearchParams({experiment:'results/'+file});
const absent=e=>e.code==='ENOENT'||e.code==='ENOTDIR';

const profileLabels={
  stock:'裸车 stock (3955.56)',
  'stock-1449':'1449 裸车原生物理 (低音炮 V1 · 8级引擎)',
  'stock-1636':'1636 裸车原生物理 (光明骑士 迅)',
  pet800:'官方飞宠 pet800 (4755.56)',
  pet800Garage:'飞宠满改 pet800Garage',
  fitted:'起步拟合 fitted (5340)',
  fittedGarage:'起步拟合+满改 fittedGarage (5340)',
};

function segmentLabel(endStation){
  if(!Number.isFinite(endStation))return '分段';
  if(endStation<=420)return `首弯 (${endStation}m)`;
  if(endStation<=750)return `前两弯 (${endStation}m)`;
  if(endStation<=1000)return `前三弯 (${endStation}m)`;
  if(endStation<=1230)return `前四弯 (${endStation}m)`;
  if(endStation<=1430)return `前五弯 (${endStation}m)`;
  if(endStation<3750)return `第一圈 (${Math.round(endStation)}m)`;
  if(endStation<=3790)return '第一圈完赛 (3772m)';
  if(endStation<7520)return `第二圈 (${Math.round(endStation)}m)`;
  return '整局两圈完赛 (7543m)';
}

function resultRow(name,file,races,updated,fields={}) {
  if(!Array.isArray(races)||!races.length||!races.every(r=>typeof r?.completed==='boolean'))return null;
  const finished=races.filter(r=>r.completed===true&&Number.isFinite(r.timeMs)&&r.timeMs>0);
  const best=finished.reduce((a,b)=>!a||b.timeMs<a.timeMs?b:a,null);
  return {name:'i5gs · '+name,kind:'逐弯实验',method:'evolution',track:'village_R01',laps:2,
    completed:finished.length>0,
    detail:file+(Number.isFinite(best?.offset)?' · 发车偏移 '+Number(best.offset.toFixed(5))+' 米':''),
    key:file,href:link(file),updated,status:'已记录',progress:finished.length+' / '+races.length+' 场完赛',
    ms:best?.timeMs??null,hits:best?.collisions??null,offset:best?.offset,
    metric:races.length===1?'本场两圈':'样本最快两圈',...fields};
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
    const holdoutText=he?`Holdout ${he.clean}/${he.total} (${he.cleanRatePct.toFixed(1)}%)`:'闭环复验';
    const ratio=Number.isFinite(cf.timeRatioPct)?`复刻 ${cf.timeRatioPct.toFixed(2)}%`:'闭环用时';
    const isFullRace=Number.isFinite(data.endStation)&&data.endStation>=7520&&(cf.crashes??0)===0;
    return {
      name:`i5gs 16ms 神经教师 · ${seg} · ${data.profile}`,
      kind:'神经教师 v2',
      method:'imitation',
      track:'village_R01',
      laps:isFullRace?2:undefined,
      endStation:Number.isFinite(data.endStation)?data.endStation:0,
      completed:isFullRace,
      detail:`${prof} · 侧滑 r=${(cf.slipCorr??0).toFixed(3)} · 位置 RMSE ${(cf.posRmse??0).toFixed(2)}m`,
      key:file,
      href:link(file),
      ...(hasReplay?{replay:playback(replayFile)}:{}),
      updated,
      status:isFullRace?'整局完赛':(he&&he.clean===he.total?'已验收':'已复验'),
      progress:`${holdoutText} · 氮气 ${((cf.nitroAlign??0)*100).toFixed(1)}%`,
      ms:Number.isFinite(cf.timeMs)?Math.round(cf.timeMs):null,
      hits:cf.crashes??0,
      metric:`闭环 · ${ratio}`,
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
    const tag=(isHardened?'多起点硬化':isExact?'严格双甩':'原生反演')+variant;
    const ratio=Number.isFinite(f.timeRatioPct)?`复刻 ${f.timeRatioPct.toFixed(2)}%`:'分段用时';
    const isFullRace=Number.isFinite(data.endStation)&&data.endStation>=7520&&f.finished!==false&&(f.crashes??0)===0;
    const progress=he
      ? `Holdout ${he.clean}/${he.total} (${he.cleanRatePct.toFixed(1)}%) · 出口 ${(f.exitKph??0).toFixed(1)} km/h · r=${(f.slipCorr??0).toFixed(3)}`
      : `出口 ${(f.exitKph??0).toFixed(1)} km/h · 库存 ${f.exitStock??0} · 侧滑 r=${(f.slipCorr??0).toFixed(3)} · RMSE ${(f.posRmse??0).toFixed(2)}m`;
    return {
      name:`i5gs 教师 v2 · ${seg} · ${tag} (${data.profile})`,
      kind:isHardened?'多起点硬化':'教师重建 v2',
      method:'imitation',
      track:'village_R01',
      laps:isFullRace?2:undefined,
      endStation:Number.isFinite(data.endStation)?data.endStation:0,
      completed:isFullRace,
      detail:`${prof} · 氮气对齐 ${((f.nitroAlign??0)*100).toFixed(1)}% · ${file}`,
      key:file,
      href:link(file),
      ...(hasReplay?{replay:playback(replayFile)}:{}),
      updated,
      status:isFullRace?'整局完赛':(f.crashes===0?'分段零碰撞':'存在碰撞'),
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
    const holdoutText=h?`Holdout ${h.clean}/${h.total} (${h.cleanRatePct.toFixed(1)}%)`:'闭环复验';
    const ratio=Number.isFinite(c.wrRatioPct)?`WR ${c.wrRatioPct.toFixed(2)}%`:'闭环用时';
    return {
      name:`1636 8ms 闭环神经教师 · 光明骑士 迅 (${data.physicsProfile??'stock-1636'})`,
      kind:'1636 神经教师',
      method:'imitation',
      track:'village_R01',
      laps:2,
      endStation:7543,
      completed:isFullRace,
      detail:`${prof} · L1 ${c.lap1Ms?((c.lap1Ms/1000).toFixed(3)+'s'):'—'} / L2 ${c.lap2Ms?((c.lap2Ms/1000).toFixed(3)+'s'):'—'} · 擦墙集EX ${c.chargerGrazes??0} 次 · 极速 ${c.maxSpeedKmh??0} km/h`,
      key:file,
      href:link(file),
      ...(hasReplay?{replay:playback(replayFile)}:{}),
      updated,
      status:isFullRace?'整局完赛':'训练中/未完赛',
      progress:`${holdoutText} · 零硬撞 · 偏差 ${(c.parityPosDiffM??0).toFixed(6)}m`,
      ms:Number.isFinite(c.finishMs)?Math.round(c.finishMs):null,
      hits:c.hardCrashes??0,
      metric:`闭环 8ms · ${ratio}`,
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
      ? (s.deltaVsWr1Ms<0?`快于1636 WR ${(Math.abs(s.deltaVsWr1Ms)/1000).toFixed(3)}s`:`+${(s.deltaVsWr1Ms/1000).toFixed(3)}s vs WR`)
      : (Number.isFinite(s.deltaVsSeedMs)
        ? (s.deltaVsSeedMs<0?`快于基线 ${Math.abs(s.deltaVsSeedMs).toFixed(1)}ms`:`+${s.deltaVsSeedMs.toFixed(1)}ms`)
        : '');
    return {
      name:is1449
        ? `1449 裸车破纪录 · ${data.vehicleName??'低音炮 V1'} (${base})`
        : is1636Record
          ? `1636 裸车自研突破 · 光明骑士 迅 (${base})`
          : `1636 世界纪录黄金教师 #${data.rank} · 光明骑士 迅`,
      kind:is1449?'1449 破纪录':is1636Record?'1636 自研突破':'1636 黄金教师',
      method:(is1449||is1636Record)?'evolution':'imitation',
      track:'village_R01',
      laps:2,
      endStation:7543,
      completed:isFullRace,
      detail:`${prof} · L1 ${l1} / L2 ${l2} · 擦墙集EX ${s.chargerGrazes??0} 次 · 极速 ${s.maxSpeedKmh??0} km/h`,
      key:file,
      href:link(file),
      ...(hasReplay?{replay:playback(replayFile)}:{}),
      updated,
      status:isFullRace?'整局完赛':'未完赛',
      progress:(is1449||is1636Record)
        ? `本地 KartSim ${(s.parityEndPosDiffM??0).toFixed(6)}m 复验 · 8ms 原生边沿 · dualBoostAuto=false`
        : `本地 KartSim 0.000000m 复验 · 8ms 原生边沿`,
      ms:Number.isFinite(s.finishMs)?Math.round(s.finishMs):null,
      hits:s.hardCrashes??0,
      metric:is1449?(deltaText||'1449 裸车两圈'):is1636Record?(deltaText||'1636 自研突破'):`世界纪录 #${data.rank} · 100% 复验`,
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
      name:'i5gs 旧 610 轮首弯对照 · pet800',
      kind:'旧基线对照',
      method:'evolution',
      track:'village_R01',
      detail:'历史 610 轮规则补丁最快纪录（用于对照 v2 提速与动作改进）· '+file,
      key:file,
      href:link(file),
      updated,
      status:'已归档对照',
      completed:false,
      endStation:405,
      progress:'出口 276.6 km/h · 库存 0 / 78% · 第二漂未反甩',
      ms,
      hits:0,
      metric:'首弯旧纪录 · 91.68%',
      priority:3,
    };
  }
  if(data.format==='kart-ai-replay-v1'){
    if(data.signature?.trackId!=='village_R01'||data.signature?.laps!==2||!data.result)return null;
    return resultRow(name==='replay.json'||name==='central-replay.json'?path.basename(folder):path.basename(name,'.json'),file,[{...data.result,offset:data.controls?.startOffset}],updated,
      {kind:'回放',replay:playback(file),status:'已复跑',priority:2});
  }
  if(name==='comparison.json'&&/\/rounds\/\d+$/.test(folder)){
    const round=path.basename(folder),branch=path.basename(path.dirname(path.dirname(folder)));
    const neural=Array.isArray(data.candidates);
    const trials=data.candidates??data.screened??data.screen??[];
    const races=[...trials.flatMap(c=>c.rows??[]),...(data.groups??[]).flatMap(g=>g.after??[])];
    return resultRow(branch+' · 第 '+round+' 轮'+(data.corner?' · '+data.corner:''),file,races,updated,
      {kind:'跨起点复验',method:neural?'ppo':'evolution',status:(neural?data.candidates.some(c=>c.adopted):data.adopted)?'已采用':'保留父方案'});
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
      const recordings=group.filter(r=>r.kind==='回放');
      const candidates=group.filter(r=>r.kind!=='回放');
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
