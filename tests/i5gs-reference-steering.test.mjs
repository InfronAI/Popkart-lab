import assert from 'node:assert/strict';
import test from 'node:test';
import {referenceSteering,recoveryOverride} from '../experiments/highway/core/i5gs-reference-steering.mjs';

test('Left/right offset at same demo point causes corresponding steering, brake only if threshold exceeded before turn',()=>{
  const obs=Array(33).fill(0);
  obs[11]=1;
  const segment={ahead:20,shift:-6,slip:0,brakeKmh:125};
  obs[0]=120/360;
  assert.equal(referenceSteering(segment,obs),1);
  obs[0]=130/360;
  assert.equal(referenceSteering(segment,obs),9);
  assert.equal(referenceSteering({...segment,shift:6},obs),10);
  assert.equal(referenceSteering({...segment,shift:0},obs),0);
});

test('Low speed escape limited to specified turn section, control returned after 320 ms and cooldown applied',()=>{
  const obs=Array(33).fill(0);
  obs[11]=1;
  const recover=recoveryOverride({keys:[34],maxKmh:75,angle:.6,hold:320,action:1});
  assert.equal(recover(15,obs,10,0),10);
  assert.equal(recover(34,obs,10,0),1);
  assert.equal(recover(34,obs,0,256),1);
  assert.equal(recover(35,obs,10,256),10);
  assert.equal(recover(34,obs,10,320),10);
  assert.equal(recover(34,obs,10,512),10);
  assert.equal(recover(34,obs,10,576),1);
  obs[0]=90/360;
  assert.equal(recover(34,obs,10,1152),10);
});
