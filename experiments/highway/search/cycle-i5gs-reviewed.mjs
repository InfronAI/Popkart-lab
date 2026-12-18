import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {atomicJson,readJson} from '../../../apps/training-lab/src/storage.mjs';
import {runUnderLock} from '../../shared/process-lock.mjs';
import {hash} from '../core/i5gs-demonstration.mjs';

const [mode,manifest]=process.argv.slice(2);
assert.ok(['once','continuous'].includes(mode)&&manifest,'Usage: cycle-i5gs-reviewed once|continuous Experiment List.json');
const dir=path.dirname(path.resolve(manifest));
runUnderLock(dir,'cycle.lock','I5GS_REVIEW_CYCLE');
const entries=readJson(path.resolve(manifest));
assert.ok(Array.isArray(entries)&&entries.length);
const supported=['tune-i5gs-preview','evolve-i5gs-corners','train-i5gs'];
for(const e of entries)assert.ok(supported.includes(e.command)&&typeof e.directory==='string');
const stateFile=path.join(dir,'cycle-state.json');
const state=readJson(stateFile,{reference:hash,entries,cursor:0,pending:null});
assert.equal(state.reference,hash);
assert.deepEqual(state.entries,entries);
const cli=fileURLToPath(new URL('../../../bin/lab.mjs',import.meta.url));
function invoke(e,action,output){
  const args=[cli,e.command,action,output,...(e.seed?[path.resolve(dir,e.seed)]:[])];
  const child=spawnSync(process.execPath,args,{stdio:'inherit'});
  if(child.error)throw child.error;
  assert.equal(child.status,0,'This round execution or replay not complete; position reserved for recovery');
}
do {
  const e=entries[state.cursor],output=path.resolve(dir,e.directory);
  const completed=()=>{
    const s=readJson(path.join(output,'state.json'),null);
    return s?s.round-Number(e.command==='train-i5gs'):0;
  };
  if(!state.pending){
    state.pending={cursor:state.cursor,before:completed()};
    atomicJson(stateFile,state);
  }
  assert.equal(state.pending.cursor,state.cursor);
  const before=state.pending.before;
  if(completed()===before)invoke(e,'once',output);
  assert.equal(completed(),before+1,'Experiment round changed by other write process');
  const reviewFile=path.join(output,'reference-reviews',(before+1)+'.json');
  if(!readJson(reviewFile,null))invoke(e,'review',output);
  const review=readJson(reviewFile),prior=readJson(path.join(output,'reference-reviews',before+'.json'));
  assert.equal(review.identity.reference,hash+':0');
  assert.equal(review.identity.round,before+1);
  assert.deepEqual(review.testedFocus,prior.next,'This round experiment inconsistent with issues raised in previous round replay');
  state.last={command:e.command,round:before+1,review:path.relative(dir,reviewFile),analysis:review.analysis};
  state.cursor=(state.cursor+1)%entries.length;state.pending=null;
  atomicJson(stateFile,state);
  console.log(state.last);
}while(mode==='continuous');
