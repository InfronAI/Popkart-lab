import path from 'node:path';
import { readdir, readFile, stat, realpath } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { i5gsHistory } from './i5gs-history.mjs';
import { trainingMethods } from './training-methods.mjs';
import { ROOT } from './config.mjs';

const run = promisify(execFile);
const localResults = path.resolve(ROOT, '../../results');
const highway = 'highway-evolution/live';
const track = 'village_R01';
const finished = new Set(['completed','paused','failed','stopped']);
const idPattern = /^[a-f0-9]{20}$/;
const supported = /\.(?:json|jsonl|csv|md|log)$/i;
const archiveLink = file => './api/experiment-file?' + new URLSearchParams({file});
const replayLink = id => './drive.html?evolution=' + encodeURIComponent(id);
const names = { 'bend-training':'First turn comparison training', landing:'Landing drift', drag:'Drag drift training', link:'Double boost training' };
const count = n => Number(n ?? 0).toLocaleString('en-US');
const missing = e => e.code === 'ENOENT' || e.code === 'ENOTDIR';
async function list(dir) {
  try { return await readdir(dir, {withFileTypes:true}); } catch(e) { if (missing(e)) return []; throw e; }
}
async function json(file) {
  try { return JSON.parse(await readFile(file, 'utf8')); } catch(e) { if (missing(e)) return null; throw e; }
}
async function stamp(file) {
  try { return (await stat(file)).mtimeMs; } catch(e) { if (missing(e)) return 0; throw e; }
}
const recorded = (name, kind, detail, href, updated, fields={}) =>
  ({name,kind,detail,href,updated,status:'Recorded',...fields});

const studyFamilies = [
  ['evolution', /^highway-evolution(?:\/|$)/],
  ['ppo', /^(?:finetune-|highway-)/],
  ['imitation', /^(?:imitation-|(?:corner|clearance|grip)-imitation-|(?:corner|clearance)-calibration-|action-refinement-|benchmark-(?:EV8KhX|J0jEFz|rTvquF|UUvbzB)$)/],
  ['recovery', /^(?:recovery-|benchmark-U9KJ28$)/],
  ['bend', /^(?:bend-|drift-guidance-)/],
];

function isCompleted(row) {
  if (typeof row.completed === 'boolean') return row.completed;
  return Number.isFinite(row.ms) && row.ms > 0;
}

function compareResults(a, b) {
  const compA = isCompleted(a);
  const compB = isCompleted(b);
  if (compA !== compB) return compA ? -1 : 1;
  const scoredA = Number.isFinite(a.ms) && a.ms > 0;
  const scoredB = Number.isFinite(b.ms) && b.ms > 0;
  if (compA) {
    if (scoredA !== scoredB) return scoredA ? -1 : 1;
    if (scoredA && a.ms !== b.ms) return a.ms - b.ms;
  } else {
    const distA = Number.isFinite(a.endStation) ? a.endStation : 0;
    const distB = Number.isFinite(b.endStation) ? b.endStation : 0;
    if (distA !== distB) return distB - distA;
    if (scoredA !== scoredB) return scoredA ? -1 : 1;
    if (scoredA && a.ms !== b.ms) return a.ms - b.ms;
  }
  return (a.priority ?? 3) - (b.priority ?? 3)
    || (b.updated || 0) - (a.updated || 0)
    || a.name.localeCompare(b.name)
    || String(a.detail ?? '').localeCompare(String(b.detail ?? ''));
}

function summarizeMethods(rows) {
  return Object.keys(trainingMethods).map(id => {
    const records = rows.filter(row => row.method === id);
    // Prefer a formally adopted run, then the most recent measured result.
    const rank = row => row.priority === 0 ? 3 : Number.isFinite(row.ms) ? 2 : row.active ? 1 : 0;
    const example = records.reduce((best, row) => !best || rank(row) > rank(best)
      || (rank(row) === rank(best) && (row.updated || 0) > (best.updated || 0)) ? row : best, null);
    return { id, count:records.length, active:records.filter(row => row.active).length, example };
  });
}

export function experimentHistory(results = localResults) {
  const caches = new Map();
  const scanI5gs=i5gsHistory(results);
  async function build(data, project) {
    const rows = [];
    for (const archive of await list(path.join(data,'archives'))) {
      if (!archive.isDirectory()) continue;
      for (const job of await list(path.join(data,'archives',archive.name))) {
        if (!job.isDirectory()) continue;
        const relative=path.join('archives',archive.name,job.name,'task.json');
        const t=await json(path.join(data,relative)); if (!t?.config) continue;
        rows.push(recorded(t.name,'Archive PPO',t.id,archiveLink(relative),Date.parse(t.updatedAt),{
          sourceTask:t.id,method:t.initialPolicy === 'imported' && !t.steps ? 'other' : 'ppo',track:t.config.trackId,status:'Archived', progress:count(t.steps)+' / '+count(t.config.totalSteps)+' Step',
          ms:t.bestMs,metric:'Run best',laps:t.config.laps
        }));
      }
    }
    const replayIds = new Set();
    for (const dir of await list(path.join(data,'highway-evolution'))) {
      if (!dir.isDirectory() || !idPattern.test(dir.name)) continue;
      const file=path.join(data,'highway-evolution',dir.name,'report.json');
      const r=await json(file); if (!r?.row) continue;
      replayIds.add(dir.name);
      rows.push(recorded('Two lap input replay','Replay',r.id+' · Start offset '+r.row.offset+' m',replayLink(dir.name),await stamp(file),{
        status:'Re-run',method:'evolution',track,laps:2,ms:r.row.timeMs,metric:'This run time',hits:r.row.collisions,progress:'Lap '+r.generation+' Gen',key:dir.name
      }));
    }
    if (!project) return rows;
    const root=path.join(results,highway);
    const live=(file)=>archiveLink(path.join('results',highway,file));
    const [search,stand,sweep]=await Promise.all(['search.json','verified/standings.json','sweep/status.json'].map(f=>json(path.join(root,f))));
    let processes;
    try { processes=(await run('ps',['-axo','command='],{maxBuffer:8*1024*1024})).stdout.split('\n'); } catch { /* Process inspection is optional on other platforms. */ }
    const resultsAbs = path.resolve(results);
    const isDefaultResults = resultsAbs === path.resolve(localResults);
    for (const cmd of processes ?? []) {
      const m = /\b(reconstruct-i5gs-teacher|harden-i5gs-teacher|train-i5gs-neural-teacher)\s+([^\s]+)/.exec(cmd);
      if (!m) continue;
      const [, tool, target] = m;
      const matchesHere = path.isAbsolute(target)
        ? (path.resolve(target).startsWith(resultsAbs + path.sep) || path.resolve(target) === resultsAbs)
        : (isDefaultResults && (target === 'results' || target.startsWith('results/')));
      if (!matchesHere) continue;
      const profile = /--profile\s+([^\s]+)/.exec(cmd)?.[1] ?? 'pet800';
      const station = /--end-station\s+(\d+)/.exec(cmd)?.[1];
      const exact = /--exact-maneuver\s+true/.test(cmd);
      const label = tool === 'reconstruct-i5gs-teacher'
        ? `i5gs Teacher v2 · ${station ? (Number(station) <= 420 ? 'First turn' : 'First two turns') + ` (${station}m)` : 'Split'} · ${exact ? 'Strict double drift' : 'Native inverse'} (${profile})`
        : tool === 'harden-i5gs-teacher'
          ? `i5gs Multi-start hardening · ${path.basename(target)}`
          : `i5gs 16ms Neural Teacher training · ${path.basename(target)}`;
      rows.push(recorded(label, 'Running', `${tool} -> ${target}`, archiveLink('results/i5gs/teacher-v2'), Date.now(), {
        track, method: 'imitation', status: 'In progress', active: true, priority: 1,
        progress: `Running in background (${profile})`,
      }));
    }
    const liveRow=(script,name,detail,href,progress,fields={})=>{
      const projectDir = path.dirname(results);
      const entrypoints = ['experiments/highway/search', 'bin/legacy', ''].map(dir => path.resolve(projectDir, dir, script));
      const directories = [root, path.relative(projectDir, root)];
      const active = processes?.some(cmd => entrypoints.some(file =>
        directories.some(dir => cmd.trimEnd().endsWith(' ' + file + ' ' + dir + ' continuous'))));
      rows.push(recorded(name,'Continuous search',detail,href,0,{track,laps:2,method:'evolution',progress,status:active?'In progress':processes?'Saved':'Checkpoint exists',active,priority:1,...fields}));
    };
    if (stand?.champion) {
      const c=stand.champion;
      const report=await json(path.join(data,'highway-evolution',c.id,'report.json'));
      liveRow('verify-highway-leaders.mjs','Village Highway · Official run and cross-start re-verification',c.id,live('verified/progress.md'),
        count(stand.seen?.length)+' checked combinations',{priority:0,ms:c.centralMs,metric:'Official · Center two laps',hits:report?.row?.collisions,replay:replayIds.has(c.id)?replayLink(c.id):null});
    }
    if (search) liveRow('evolve-highway.mjs','Village Highway · Two lap combination search',search.elites?.[0]?.id,live('search.json'),
      'Lap '+count(search.generation)+' Gen · '+count(search.evaluations)+' Run',{ms:search.elites?.[0]?.sample?.timeMs,metric:'Search candidate · Center two laps',hits:search.elites?.[0]?.sample?.collisions});
    if (sweep) liveRow('sweep-highway-sectors.mjs','Village Highway · Per-turn fine-tuning','19 turns per lap',live('sweep/progress.md'),
      count(sweep.processed)+' Segment · '+count(sweep.races)+' Run · '+count(sweep.proposed)+' Set of candidates');
    const duels=path.join(root,'verified/duels');
    for (const f of await list(duels)) {
      if (!f.isFile() || !/^[a-f0-9]{20}\.json$/.test(f.name)) continue;
      const d=await json(path.join(duels,f.name)); if (!d?.first) continue;
      const groups=[d.first,d.fresh,...(d.rare?.groups??[])].filter(Boolean);
      const central=d.first.rows.find(r=>r.offset===0)?.candidate;
      rows.push(recorded(d.promoted?'Re-verification uses new run':'Re-verification keeps original run','Cross-start re-test',d.challenger,live('verified/duels/'+f.name),Date.parse(d.at),{
        track,laps:2,method:'evolution',status:d.promoted?'Adopted':'Re-verified',ms:central?.timeMs,metric:'Candidate · Center two laps',hits:central?.collisions,
        progress:groups.map(g=>g.rows.length).join(' + ')+' starts',replay:replayIds.has(d.challenger)?replayLink(d.challenger):null
      }));
    }
    // Keep original experiment directories browsable, including older branches and nested evaluation runs.
    async function studies(relative, trackId) {
      for (const item of await list(path.join(results,relative))) {
        const name=item.name;
        if (name.startsWith('.') || !(item.isDirectory() || (item.isFile() && supported.test(name)))) continue;
        const sub=path.join(relative,name);
        if (sub==='highway-evolution' || sub===highway) {await studies(sub,track);continue;}
        if (relative===highway && ['verified','reviews','sweep'].includes(name)) {
          rows.push(recorded('Per-turn archive · '+name,'Experiment data',sub,archiveLink('results/'+sub),await stamp(path.join(results,sub)),{track,method:'evolution'}));continue;
        }
        let title=name, assigned=trackId;
        const method=studyFamilies.find(([,pattern])=>pattern.test(sub))?.[0] ?? 'other';
        const fields={method};
        if (item.isDirectory()) {
          const lab=await json(path.join(results,sub,'lab-task.json'));
          if (lab?.name) title=lab.name;
          if (lab?.id) fields.sourceTask=lab.id;
          if (method !== 'other' && method !== 'evolution') {
            const evalDir = sub.startsWith('finetune-') ? 'ppo/evaluation' : 'evaluation';
            const report=await json(path.join(results,sub,evalDir,'report.json'));
            if (report?.config && Number.isFinite(report.count)) {
              assigned=report.config.trackId;
              Object.assign(fields,{ms:report.medianMs,metric:'Evaluate median time',laps:report.config.laps,
                progress:count(report.completed)+' / '+count(report.count)+' races completed'});
            }
          }
          if (!assigned) {
            const f=await json(path.join(results,sub,'summary.json')) ?? await json(path.join(results,sub,'report.json'));
            assigned=f?.config?.trackId ?? f?.signature?.trackId;
          }
        }
        rows.push(recorded(title,'Experiment data',sub,archiveLink('results/'+sub),await stamp(path.join(results,sub)),{...fields,track:assigned}));
      }
    }
    await studies('',undefined);
    for(const row of await scanI5gs())rows.push(row);
    return rows;
  }
  // Share concurrent history scans across tabs for this data directory.
  return async function page({data,project,tasks,bend,query}) {
    const key=(project?'local:':'user:')+data;
    let historyCache=caches.get(key);
    if (!historyCache || Date.now()-historyCache.at>15000) {
      const value=build(data,project);
      historyCache={at:Date.now(),value};caches.set(key,historyCache);
      value.catch(()=>{if(caches.get(key)?.value===value)caches.delete(key);});
    }
    const history=await historyCache.value;
    const sources=new Map(history.filter(r=>r.kind==='Experiment data' && r.sourceTask).map(r=>[r.sourceTask,r.method]));
    const rows=history.map(r=>r.kind==='Archive PPO' && sources.has(r.sourceTask) ? {...r,method:sources.get(r.sourceTask)} : r);
    for(const t of tasks) rows.push({kind:'PPO',name:t.name,detail:t.id,taskId:t.id,track:t.config.trackId,
      method:sources.get(t.id) ?? (t.initialPolicy === 'imported' && !t.steps ? 'other' : 'ppo'),
      ms:t.bestMs,metric:'Run best',laps:t.config.laps,progress:count(t.steps)+' / '+count(t.config.totalSteps)+' Step',
      updated:Date.parse(t.updatedAt),active:!finished.has(t.status),priority:!finished.has(t.status)?1:2});
    for(const b of bend.history) rows.push(recorded(names[b.kind]??b.kind,'Corner training',b.id,'./bend-training.html?run='+b.id,Date.parse(b.completedAt),
      {track,method:'bend',status:'Completed',progress:'Seed '+b.seed}));
    if(bend.active) rows.push(recorded('Cornering Technique Training','Corner training',bend.active.id,'./bend-training.html',Date.now(),{track,method:'bend',priority:1,active:true,status:'In progress',progress:bend.active.iteration+' / '+bend.active.total+' Round'}));
    const term=(query.get('q')??'').trim().toLowerCase();
    const scope=query.get('track'),kind=query.get('kind'),status=query.get('status');
    const method=query.get('method');
    const raceTime=ms=>Number.isFinite(ms)?Math.floor(ms/60000)+':'+String(Math.floor(ms/1000)%60).padStart(2,'0')+'.'+String(ms%1000).padStart(3,'0'):'';
    const normalized=rows.map(r=>typeof r.completed==='boolean'?r:{...r,completed:isCompleted(r)});
    const baseMatches=normalized.filter(r=>(!method||r.method===method) && (!scope||r.track===scope)
      && (!kind||r.kind===kind||(kind==='Replay'&&r.replay))
      && (!term||[r.name,r.detail,r.track,r.kind,r.key,raceTime(r.ms)].some(s=>s?.toLowerCase().includes(term))));
    const matches=baseMatches.filter(r=>!status||status==='all'
      ||(status==='completed'?r.completed
        :status==='incomplete'?!r.completed
        :status==='running'?Boolean(r.active)
        :!r.active));
    const sort=query.get('sort')==='recent'?'recent':'time';
    matches.sort(sort==='recent'
      ? (a,b)=>(b.updated||0)-(a.updated||0)||compareResults(a,b)
      : compareResults);
    const size=25,pages=Math.max(1,Math.ceil(matches.length/size));
    const page=Math.min(pages,Math.max(1,Number.parseInt(query.get('page'),10)||1));
    const methods=summarizeMethods(normalized);
    const standings=normalized.find(row=>row.method==='evolution' && row.priority===0);
    const bestCompleted=project ? normalized.filter(r=>r.completed&&Number.isFinite(r.ms)&&r.ms>0).sort((a,b)=>a.ms-b.ms)[0] : null;
    const overview={
      active:normalized.filter(row=>row.active).length,
      methods:methods.filter(method=>method.count>0).length,
      officialMs:standings?.ms ?? bestCompleted?.ms ?? null,
    };
    const counts={
      all:baseMatches.length,
      completed:baseMatches.filter(r=>r.completed).length,
      incomplete:baseMatches.filter(r=>!r.completed).length,
      running:baseMatches.filter(r=>r.active).length,
    };
    return {overview,methods,counts,total:normalized.length,matched:matches.length,page,pages,size,sort,rows:matches.slice((page-1)*size,page*size)};
  };
}

export async function experimentFile(data, project, relative, results=localResults) {
  const parts=(relative??'').split('/');
  const fromResults=parts.shift()==='results';
  const archived=!fromResults && relative?.startsWith('archives/') && parts.length===3 && parts[2]==='task.json';
  if ((!project && fromResults)||(!fromResults && !archived)||parts.some(s=>!s||s.startsWith('.')||s.includes('\\')||s.includes('\0'))) return null;
  const root=fromResults?results:path.join(data,'archives');
  const file=path.join(root,...parts);
  try {
    if (await realpath(file)!==path.join(await realpath(root),...parts)) return null;
    const info=await stat(file);
    if(info.isDirectory() && fromResults) return {children:(await list(file)).filter(v=>!v.name.startsWith('.')&&(v.isDirectory()||v.isFile()&&supported.test(v.name))).map(v=>({name:v.name,dir:v.isDirectory()})).sort((a,b)=>Number(b.dir)-Number(a.dir)||a.name.localeCompare(b.name))};
    return info.isFile()&&supported.test(file)?{file}:null;
  } catch(e) { if(missing(e))return null;throw e; }
}
