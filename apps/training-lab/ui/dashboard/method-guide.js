import { trainingMethods } from '../../src/training-methods.mjs';
import { $ } from './presentation.js';

const guide = {
  imitation: {
    fit: 'Core Mainline · Highest Priority',
    fitTone: '',
    intro: 'Current ROI highest main path: Compressing native golden teacher into an end-to-end closed-loop neural network with zero-clock dependency (multi-frequency Fourier track space encoding + Clean Tube-DAgger), covering two main lines: 1587 (16ms, 1:39.395) and 1636 Light Knight Xun (8ms, 1:31.296 World Record 100% Reproduction).',
    input: '1587 uses 71-dimensional 16ms observation; 1636 flagship route upgraded to 90-dimensional two-lap non-aliasing multi-frequency Fourier (max frequency 2048, wavelength 3.9m) + local action memory, outputting 5-head decomposed native 8ms edges (including L+R key presses, mini-boost on drift exit, manual dual boost, and EX physics window mask).',
    update: 'First, perform behavior cloning with jump/impulse edge weighting on golden teacher and zero-collision safety corridor trajectories, then use Clean Tube-DAgger to collect only zero-collision line-hugging divergence frames for iterative annotation (1636 route uses Apple Silicon Accelerate 3-layer 256-wide residual network for accelerated training).',
    evaluation: '1636 (stock-1636 pure native) has achieved 11,412 steps of fully autonomous 8ms closed-loop two-lap finish at 1:31.296 (100.00% world record reproduction, 3.650s faster than i5gs, 0 hard collisions, 0 divergences, 0.000000m re-verification); 1587 (pet800) full game closed-loop at 1:39.395 (95.52%), with the first two turns independently holding out at 25/25 (100%).',
  },
  recovery: {
    fit: 'Recommended Second Stage · High Cost-Effectiveness',
    fitTone: '',
    intro: 'Low-cost reinforcement solution following 16ms closed-loop neural teacher: specifically supplements slight off-center pull-back capability during high-speed wall-hugging at 280–315 km/h, avoids chain wall-grabs, and does not disrupt original drift-cut and continuous-boost rhythm.',
    input: 'Using high-standard 16ms closed-loop neural teacher as parent model, apply small steering or speed perturbations on different road sections, collect recovery states deviating from center line but not yet hitting wall, and use golden corridor for correction guidance.',
    update: 'Jointly minimize classification loss of off-center recovery samples and output KL/MSE anchor loss on normal driving samples, ensuring ”recoverable” and ”zero degradation on normal line”.',
    evaluation: 'Pair-test completion rate under perturbation and worst-time loss with same model and start point; old version reduced worst-time loss from 3.216s to 1.232s in 24 perturbed scenarios, upgrading to 16ms neural teacher allows direct use as robust base before PPO fine-tuning.',
  },
  ppo: {
    fit: 'High start fine-tuning only · Training from scratch disabled',
    fitTone: 'muted',
    intro: 'Not suitable for exploring world-class runs from scratch, but highly suitable for lightweight reinforcement learning fine-tuning with low learning rate + KL anchor under random start offset after 1636 closed-loop neural teacher (1:31.296) completion, autonomously finding high-throughput robust lines at 290 km/h turn 2 downhill fork.',
    input: 'Existing built-in standard PPO uses 28/33 observation dimensions, 64ms (4 frames per decision), and 12/15 discrete actions (missing simultaneous key press counter-steer 29), facing precision and action space bottlenecks; subsequent integration requires migration to 16ms native key code action space and binding nitro stock economy reward.',
    update: 'Based on GAE + PPO clipped updates; when resuming from imitation start, must use extremely low learning rate (≤ 3e-5) and add KL penalty to teacher policy distribution to prevent high learning rate from corrupting existing drift and nitro preparation strategies.',
    evaluation: 'Independent start point evaluates completion rate, collisions, and median time. Historical comparison shows: old 64ms PPO resuming with learning rate 3e-4 degraded performance to 2:56.032, only preserving 2:30.192 when reduced to 3e-5; thus, this project explicitly states ”first refine teacher and closed-loop distillation, then lightweight PPO fine-tuning”.',
  },
  evolution: {
    fit: 'Evolved to v2 physics-guided beam search',
    fitTone: '',
    intro: 'Old version 19-turn manual parameter rule evolution (2:09.616) is obsolete due to insufficient expressiveness; its evolved form is current v2 physics-guided diversity beam search + IEEE-754 prefix checkpoint + multi-scale run smoothing, directly searching 16ms native key codes.',
    input: 'Directly targets 16ms native keyboard mask (including simultaneous key press 29/61, EX 64, and mini-boost after drift), guided by i5gs raw KSV full state trajectory, bridge-front 2 nitro stock economy, and zero-error nitro cut constraints, supports --prefix disable reset continuous relay.',
    update: '8-core parallel 5-pool niche beam search (charge/max speed/reference alignment/behavioral niche/global optimum) + run boundary and frame-by-frame coordinate smoothing, verified frame-by-frame 0.000000m by official createKeyboardDrive.',
    evaluation: 'Completed two laps of Village Highway (0→7,543.1m) with zero collisions and continuous run, advanced through three iterations from r1 1:43.810 (91.46%) → r2 1:40.929 (94.07%) to flagship r3 1:39.395 (95.52%, second lap net 48.964s / 95.98%, 31 nitro zero-error cut alignment 96.0%, RMSE 4.74m).',
  },
  bend: {
    fit: 'Mechanism verification tool · Continuous system integration required',
    fitTone: 'muted',
    intro: 'Used for single-point verification of underlying physics mechanisms (drift >50.19° exit force, simultaneous key press 29 no drift interruption, landing drift buffer, 0.5s mini-boost window after drift), not suitable for direct concatenation of entire run after isolated corner tuning.',
    input: 'Fixed car model and local corner section, execute native keys at 16ms physics step and align frame-by-frame with i5gs KSV, verifying if single operation can trigger target physics event.',
    update: 'Compare different drift initiation timings, simultaneous key press counter-steer duration, and nitro connection at unified entry, clarifying physical boundaries (e.g., bare car 3955.56 start thrust hard difference and nitro period loose W immediate nitro cut mechanism).',
    evaluation: 'Mechanism conclusions directly inform v2 solver search constraints and action space, while actual corner optimization inherits real preceding vehicle states via --prefix execution.',
  },
};

const order = ['imitation', 'recovery', 'ppo', 'evolution', 'bend'];

export function renderMethodGuide() {
  $('method-index').innerHTML = order.map(id =>
    `<a href="#method-${id}">${trainingMethods[id]}</a>`).join('');
  $('method-guide').innerHTML = order.map(id => {
    const item = guide[id];
    return `<article class="panel method-card" id="method-${id}" tabindex="-1"><div class="panel-header"><h2>${trainingMethods[id]}</h2><span class="badge ${item.fitTone}">${item.fit}</span></div><p>${item.intro}</p>
      <dl><dt>Training Input</dt><dd>${item.input}</dd><dt>Optimization Process</dt><dd>${item.update}</dd><dt>Evaluation & Results</dt><dd>${item.evaluation}</dd></dl>
      <a class="button small" href="#experiments-${id}">View This Plan’s Experiment Log ↗</a></article>`;
  }).join('');
}
