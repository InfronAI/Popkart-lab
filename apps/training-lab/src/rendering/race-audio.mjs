import { collisionLevel, motorLevel } from '../../../../KartSim/client/src/vehicle/kart-audio-runtime.ts';

import { atTime } from '../../public/controls.js';

const landingTimelines = new WeakMap();
export function landingSoundAt(contacts, time, durationMs) {
  if (!contacts?.length || !(durationMs > 0)) return;
  let timeline = landingTimelines.get(contacts);
  if (timeline?.durationMs !== durationMs) {
    // The client refuses another landing while shock.ogg is still playing.
    const events = [];
    let availableAt = -Infinity;
    for (const event of contacts) {
      if (event[0] < availableAt) continue;
      events.push(event);
      availableAt = event[0] + durationMs;
    }
    timeline = { durationMs, events };
    landingTimelines.set(contacts, timeline);
  }
  const event = timeline.events[atTime(timeline.events, time)];
  if (event && time < event[0] + durationMs) return event;
}

const asset = name => new URL(name, import.meta.url);
export function createRaceAudio(button, notify, onAudibleChange) {
  let enabled = true;
  try { enabled = localStorage.getItem('kart-lab-game-sound') !== 'off'; } catch {}
  let mix, monitor, recordingOutput, loadingAudio;
  let context, manifest, selection = '', buffers, request = 0, loadingManifest;
  let music, motor, motorGain, last, origin = -1, timelineTime, clockTime, lastRate;
  let drift, driftStart, impact, impactTime, landing, landingTime, errorMessage, resuming;
  const boostLayers = [{}, {}], chargerLayer = {}, exceedLayer = {};
  const updateButton = () => {
    const audible = enabled && context?.state === 'running';
    onAudibleChange?.(audible);
    button.textContent = audible ? 'Sound on' : 'ENABLE SOUND';
    button.setAttribute('aria-pressed', String(audible));
    button.setAttribute('aria-label', audible ? 'Mute Game Sound' : 'Enable Game Sound');
  };
  updateButton();
  function stop(node) {
    if (node) { node.stop(); node.disconnect(); }
  }
  function silence() {
    stop(music); stop(motor); stop(drift); stop(impact); stop(landing);
    motorGain?.disconnect();
    music = motor = motorGain = drift = null;
    impact = landing = null; impactTime = landingTime = undefined;
    driftStart = null;
    for (const layer of [...boostLayers, chargerLayer, exceedLayer]) {
      stop(layer.source); layer.source = layer.clip = layer.start = undefined;
    }
  }
  function report(e) {
    if (e.message !== errorMessage) notify('Game Sound Temporarily Unavailable:' + e.message);
    errorMessage = e.message;
  }
  async function read(name, json = false) {
    const res = await fetch(asset(name));
    if (!res.ok) throw Error('Missing Audio Resources ' + res.status);
    return json ? res.json() : context.decodeAudioData(await res.arrayBuffer());
  }
  async function load(key, track, vehicle) {
    const token = ++request;
    selection = key; buffers = null; silence();
    try {
      loadingManifest ??= read('audio.json', true).catch(e => { loadingManifest = null; throw e; });
      manifest = await loadingManifest;
      if (token !== request) return;
      const songs = manifest.themes[track.split('_')[0]] || [];
      const clips = manifest.vehicles[vehicle] || {};
      if (!songs.length) throw Error('Track Has No Available Music');
      // A fixed choice per track/vehicle lets the live view and its saved replay share a score.
      const index = [...key].reduce((h, c) => (Math.imul(h, 31) + c.charCodeAt(0)) >>> 0, 0) % songs.length;
      const sources = { music: songs[index], ...clips };
      if (manifest.drift) sources.drift = manifest.drift;
      if (manifest.crash) sources.crash = manifest.crash;
      if (manifest.shock) sources.shock = manifest.shock;
      const unique = new Map();
      for (const file of Object.values(sources)) if (!unique.has(file)) unique.set(file, read(file));
      const decoded = await Promise.all(Object.entries(sources).map(async ([k, file]) => [k, await unique.get(file)]));
      if (token === request) { buffers = Object.fromEntries(decoded); errorMessage = null; sync(); }
    } catch (e) { if (token === request) report(e); }
  }
  function prepare(track, vehicle) {
    if ((!enabled && !recordingOutput) || !context) return;
    const key = track + '/' + vehicle;
    if (selection !== key) loadingAudio = load(key, track, vehicle);
    return loadingAudio;
  }
  function play(buffer, loop, level, offset, rate) {
    const source = context.createBufferSource(), gain = context.createGain();
    source.buffer = buffer; source.loop = loop; source.playbackRate.value = rate;
    gain.gain.value = level;
    source.connect(gain).connect(mix);
    source.onended = () => { source.disconnect(); gain.disconnect(); };
    source.start(0, offset);
    return { source, gain };
  }
  function sync() {
    if ((!enabled && !recordingOutput) || !last?.playing || !last.car || document.hidden || context?.state !== 'running') {
      silence(); return;
    }
    const { car, track, vehicle, rate, live, episode } = last;
    const key = track + '/' + vehicle;
    if (selection !== key) { void prepare(track, vehicle); return; }
    if (!buffers) return;
    const t = car.time / 1000, now = context.currentTime;
    const jumped = episode !== origin || (!live && (rate !== lastRate ||
      Math.abs(t - (timelineTime + (now - clockTime) * rate)) > 0.22));
    if (jumped) silence();
    if (!music) {
      music = play(buffers.music, true, 0.34, t % buffers.music.duration, live ? 1 : rate).source;
      timelineTime = t; clockTime = now; lastRate = rate; origin = episode;
    }
    if (buffers.motor) {
      const { pitch, gain } = motorLevel(car.motorSpeed);
      if (!motor) ({ source: motor, gain: motorGain } = play(buffers.motor, true, 0.18 * gain,
        t % buffers.motor.duration, pitch));
      motor.playbackRate.setTargetAtTime(pitch, now, 0.03);
      motorGain.gain.setTargetAtTime(0.18 * gain, now, 0.03);
    }
    // A rolling live window can start halfway through the same slide.
    // Only a known new onset (or a seek handled above) restarts a running loop.
    if (!car.drifting || (car.driftStartMs != null && car.driftStartMs !== driftStart)) {
      stop(drift); drift = null;
    }
    if (car.drifting && buffers.drift && !drift) {
      driftStart = car.driftStartMs;
      const elapsed = (car.time - (driftStart ?? car.time)) / 1000;
      drift = play(buffers.drift, true, 0.44, elapsed % buffers.drift.duration, live ? 1 : rate).source;
    }
    const hit = car.collisionSound;
    if (hit?.[0] !== impactTime) {
      stop(impact); impact = null;
      impactTime = hit?.[0];
      if (hit && buffers.crash) {
        const offset = (car.time - impactTime) / 1000;
        if (offset >= 0 && offset < buffers.crash.duration)
          impact = play(buffers.crash, false, collisionLevel(hit[1]), offset, live ? 1 : rate).source;
      }
    }
    const touchdown = landingSoundAt(car.landingSounds ?? car.landingContacts, car.time, buffers.shock?.duration * 1000);
    if (touchdown?.[0] !== landingTime) {
      stop(landing); landing = null;
      landingTime = touchdown?.[0];
      if (touchdown) {
        const gain = car.landingSounds ? touchdown[1] : Math.min(1, Math.max(0.1, Math.fround(touchdown[1] * 0.04)));
        landing = play(buffers.shock, false, gain, (car.time - landingTime) / 1000, live ? 1 : rate).source;
      }
    }
    const sounds = car.boostSound;
    for (let i = 0; i < boostLayers.length; i++)
      syncLayer(boostLayers[i], sounds?.[1 + 2*i], sounds?.[2 + 2*i]);
    syncLayer(exceedLayer, car.exceedStartMs != null ? 'exceed' : undefined, car.exceedStartMs);
    const charge = car.chargerState;
    syncLayer(chargerLayer, charge?.[1] ? 'charger' : undefined, charge?.[0]);
    function syncLayer(layer, clip, start) {
      if (layer.clip === clip && layer.start === start) return;
      stop(layer.source); layer.source = null; layer.clip = clip; layer.start = start;
      const buffer = buffers[clip], offset = (car.time - start) / 1000;
      if (buffer && offset >= 0 && offset < buffer.duration)
        layer.source = play(buffer, false, 0.55, offset, live ? 1 : rate).source;
    }
  }
  function openContext() {
    if (!context) {
      context = new AudioContext();
      mix = context.createGain();
      monitor = context.createGain();
      monitor.gain.value = enabled ? 1 : 0;
      mix.connect(monitor).connect(context.destination);
      context.addEventListener('statechange', updateButton);
    }
    if (context.state !== 'running' && !resuming)
      resuming = context.resume().then(sync).finally(() => { resuming = null; });
    return resuming;
  }
  function unlock() {
    if (!enabled) return;
    try { openContext()?.catch(report); updateButton(); }
    catch (e) { report(e); }
  }
  function stopCapture() {
    if (!recordingOutput) return;
    mix.disconnect(recordingOutput);
    for (const track of recordingOutput.stream.getTracks()) track.stop();
    recordingOutput = null;
    if (!enabled) silence();
  }
  document.addEventListener('click', event => { if (!button.contains(event.target)) unlock(); }, { capture: true });
  button.addEventListener('click', () => {
    enabled = !(enabled && context?.state === 'running');
    try { localStorage.setItem('kart-lab-game-sound', enabled ? 'on' : 'off'); } catch {}
    updateButton();
    if (monitor) monitor.gain.value = enabled ? 1 : 0;
    if (enabled) { if (!buffers) selection = ''; unlock(); } else if (!recordingOutput) silence();
  });
  document.addEventListener('visibilitychange', sync);
  window.addEventListener('pagehide', silence);
  const update = (car, track, vehicle, playing, rate, live, episode) => {
    last = { car, track, vehicle, playing, rate, live, episode };
    sync();
  };
  update.prepare = prepare;
  update.startCapture = async (track, vehicle) => {
    const ready = openContext();
    if (!context.createMediaStreamDestination) throw Error('This browser cannot export game audio tracks; mute export is available.');
    const output = context.createMediaStreamDestination();
    recordingOutput = output;
    mix.connect(output);
    try {
      if (!buffers && errorMessage) selection = '';
      await Promise.all([ready, prepare(track, vehicle)]);
      if (recordingOutput !== output) throw Error('Audio export cancelled.');
      if (!buffers || context.state !== 'running') throw Error(errorMessage || 'Cannot start game audio track.');
      const sound = output.stream.getAudioTracks()[0];
      if (!sound || sound.readyState !== 'live') throw Error('Failed to establish game audio track; mute export is available.');
      return sound;
    } catch (e) {
      if (recordingOutput === output) stopCapture();
      throw e;
    }
  };
  update.stopCapture = stopCapture;
  return update;
}
