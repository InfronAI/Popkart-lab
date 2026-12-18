import { actionIndexAt, actionKeys, atTime, KEY_LABELS } from './controls.js';

export function referenceAt(run, time) {
  const data = run?.referenceComparison;
  if (!data || data.hash !== run.signature?.referenceHash) return null;
  const sample = data.samples[atTime(data.samples, time)];
  if (!sample) return null;
  const [sampleTime, index, fraction, deviation, actualSpeed, inRange] = sample;
  const a = data.points[index], b = data.points[index + 1] ?? a;
  if (!a || !b) return null;
  return {
    x: a[0] + (b[0] - a[0]) * fraction, z: a[1] + (b[1] - a[1]) * fraction,
    time: a[2] + (b[2] - a[2]) * fraction, referenceSpeed: b[3] * 3.6,
    actualSpeed: actualSpeed * 3.6, sampleTime, deviation, inRange, index, fraction, points: data.points,
  };
}

// KSV resampling rounded each endpoint to a source frame. Interpolate those
// frame numbers, including the first segment spanning the stationary countdown.
export function matchedVideoFrame(match, clock) {
  const endpoint = t => Math.min(clock.frames - 1,
    Math.round(Math.max(0, t - clock.leadInMs) * (clock.frames - 1) / clock.raceMs));
  const first = endpoint(match.points[match.index][2]), next = endpoint(match.points[match.index + 1][2]);
  return Math.round(first + (next - first) * match.fraction);
}

// A rewind or a slow corner can match the same video frame repeatedly.
export function matchedReleases(run, clock, releaseFrames) {
  const data = run?.referenceComparison;
  if (!run?.controls?.complete || !data || data.hash !== run.signature?.referenceHash || !releaseFrames?.length) return [];
  const pending = new Map(releaseFrames.map((frame, i) => [frame, i + 1])), matches = [];
  for (const [time, index, fraction, , , inRange] of data.samples) {
    if (!inRange) continue;
    const frame = matchedVideoFrame({ points: data.points, index, fraction }, clock);
    if (!pending.has(frame)) continue;
    matches.push({ time, frame, number: pending.get(frame) });
    pending.delete(frame);
    if (!pending.size) break;
  }
  return matches;
}

const hudKeys = ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'ShiftLeft', 'ControlLeft', 'Space'];

export function modelInputMask(run, time) {
  const trace = run?.controls;
  if (trace?.source !== 'simulator-decisions' && !(trace && !trace.source && run.signature?.action === 'kart-12-v1')) return null;
  const index = actionIndexAt(trace.samples, time);
  const action = index < 0 ? null : trace.definitions?.[trace.samples[index][2]];
  if (!action) return null;
  const keys = actionKeys({ ...action, keySteer: -action.steer });
  return keys.reduce((mask, key) => mask | (1 << hudKeys.indexOf(key)), 0);
}

function inputStrip(caption, label) {
  const strip = document.createElement('div'), name = document.createElement('span');
  strip.className = 'matched-input'; strip.setAttribute('role', 'img');
  strip.append(name);
  const keys = hudKeys.map(key => {
    const cap = document.createElement('kbd');
    cap.textContent = KEY_LABELS[key].split(' ')[0];
    cap.title = KEY_LABELS[key];
    strip.append(cap); return cap;
  });
  caption.append(strip);
  return (mask, empty = 'No Record', hasEx = false) => {
    const valid = Number.isInteger(mask) && mask >= 0 && mask < (hasEx ? 128 : 64);
    const description = !valid ? empty : mask === 0 ? 'Full Release' :
      hudKeys.filter((_, i) => mask & (1 << i)).map(key => KEY_LABELS[key]).join(' + ');
    const reading = label + ' · ' + description;
    if (strip.getAttribute('aria-label') === reading && keys[6].hidden === (!valid || !hasEx)) return;
    strip.setAttribute('aria-label', reading);
    name.textContent = !valid || !mask ? reading : label;
    keys.forEach((key, i) => {
      key.hidden = !valid || (i === 6 && !hasEx);
      key.classList.toggle('pressed', valid && !!(mask & (1 << i)));
    });
  };
}

function nitroReadout(caption, chargeLabel) {
  const row = document.createElement('div');
  row.className = 'matched-nitro'; caption.append(row);
  return (stock, charge, before) => {
    const changed = Number.isInteger(before) && Number.isInteger(stock) && before !== stock;
    const count = Number.isInteger(stock) ? (changed ? before + ' → ' : '') + stock + ' Tank' : '—';
    const text = 'Nitro stock ' + count + ' · ' + chargeLabel + ' ' + (Number.isFinite(charge) ? charge + '%' : '—');
    if (row.textContent !== text) row.textContent = text;
  };
}

function sourceComparison(stage, repaint, seek, describeModelNitro) {
  const toggle = document.createElement('button');
  toggle.type = 'button'; toggle.className = 'button small'; toggle.textContent = 'ORIGINAL VS';
  let open = new URLSearchParams(location.search).get('source') === '1';
  toggle.onclick = () => { open = !open; repaint(); };
  const pair = document.createElement('div');
  const modelFigure = document.createElement('figure');
  modelFigure.className = 'matched-model';
  const modelStamp = document.createElement('figcaption');
  const modelTime = document.createElement('span');
  modelStamp.append(modelTime);
  const showModelInput = inputStrip(modelStamp, 'Model Key');
  const showModelNitro = nitroReadout(modelStamp, 'Internal Nitro');
  const figure = document.createElement('figure');
  figure.className = 'matched-source';
  figure.innerHTML = '<video playsinline muted preload="metadata" aria-label="Demonstrate Original Clip for Same Section"></video>' +
    '<figcaption><span></span><a target="_blank" rel="noopener">Play Original Sound Clip ↗</a></figcaption>';
  const video = figure.querySelector('video'), stamp = figure.querySelector('span'), listen = figure.querySelector('a');
  const showSourceInput = inputStrip(figure.querySelector('figcaption'), 'Original Clip Bright Key');
  const showSourceNitro = nitroReadout(figure.querySelector('figcaption'), 'Display Nitro');
  let sourceId, targetFrame, fps, frameCount, presentedFrame, hudRequest, hud;
  const picker = document.createElement('select');
  picker.setAttribute('aria-label', 'Locate Demo Nitro Boost');
  picker.hidden = true;
  figure.querySelector('figcaption').append(picker);
  picker.onchange = () => { if (picker.value) seek(Number(picker.value)); };
  let indexedRun, indexedHud;
  const releaseTimes = new Map();
  function updatePicker(run, clock) {
    if (indexedRun === run && indexedHud === hud) return;
    indexedRun = run; indexedHud = hud;
    const events = seek ? matchedReleases(run, clock, hud?.releaseFrames) : [];
    releaseTimes.clear();
    picker.hidden = !events.length;
    picker.replaceChildren(new Option('Locate Demo Nitro Boost (' + events.length + ' Times)', ''), ...events.map(event => {
      releaseTimes.set(event.frame, String(event.time));
      const title = 'Lap ' + event.number + ' Times · Original Clip ' + stampTime(event.frame / clock.fps);
      const reading = describeModelNitro(run, event.time);
      return new Option(reading ? title + ' · ' + reading : title, String(event.time));
    }));
    showSourceHud();
  }

  function showSourceHud() {
    if (!picker.hidden) {
      const value = releaseTimes.get(presentedFrame) ?? '';
      if (value !== picker.value) picker.value = value;
    }
    showSourceInput(hud?.masks[presentedFrame], hudRequest ? 'Loading' : 'No Record');
    const row = hud?.nitro?.[presentedFrame];
    showSourceNitro(row?.[0], row?.[1], hud?.nitro?.[presentedFrame - 1]?.[0]);
  }

  async function loadInputs(id) {
    hudRequest?.abort();
    const request = new AbortController();
    hudRequest = request;
    hud = null;
    showSourceHud();
    try {
      const response = await fetch('./api/replays/' + id + '/visual?fields=hudKeys&nitro=1', { signal: request.signal });
      if (response.ok) {
        const data = await response.json();
        if (!request.signal.aborted && data.fps === fps && data.masks?.length === frameCount) hud = data;
      }
    } catch {
      // Key annotations are optional. The original video remains playable.
    }
    if (!request.signal.aborted) {
      hudRequest = null;
      showSourceHud();
      if (hud) repaint();
    }
  }

  function stampTime(seconds) {
    const ms = Math.round(seconds * 1000);
    return Math.floor(ms / 60000) + ':' + ((ms % 60000) / 1000).toFixed(3).padStart(6, '0');
  }
  function align() {
    if (!sourceId || video.readyState < 1 || video.seeking || video.error) return;
    const presented = Math.min(frameCount - 1, Math.floor(video.currentTime * fps));
    presentedFrame = presented;
    showSourceHud();
    stamp.textContent = 'Demonstration Original Clip ' + stampTime(presented / fps);
    listen.href = './api/replays/' + sourceId + '/video#t=' + (presented / fps).toFixed(6);
    listen.hidden = false;
    if (presented !== targetFrame) video.currentTime = (targetFrame + 0.5) / fps;
  }
  video.addEventListener('loadeddata', align);
  video.addEventListener('seeked', align);
  video.addEventListener('error', () => {
    if (!sourceId || !video.error) return;
    presentedFrame = null; stamp.textContent = 'Original Clip Load Failed';
    listen.hidden = true; showSourceHud();
  });
  return {
    toggle,
    show(match, clock, run, car) {
      toggle.hidden = !clock;
      toggle.setAttribute('aria-pressed', String(open && !!clock));
      if (!open || !clock || !match) {
        if (sourceId) {
          hudRequest?.abort(); hudRequest = null; hud = null;
          sourceId = null; indexedRun = indexedHud = null;
          picker.hidden = true;
          video.removeAttribute('src'); video.load();
          pair.replaceWith(stage);
        }
        return;
      }
      modelTime.textContent = 'Model Footage ' + stampTime(match.sampleTime / 1000);
      showModelInput(modelInputMask(run, match.sampleTime), 'No Record', run.signature?.action === 'kart-ex-15-v1');
      const inventory = run.nitroInventory, i = atTime(inventory, match.sampleTime);
      const before = inventory?.[i]?.[0] === match.sampleTime ? inventory[i - 1]?.[1] : null;
      showModelNitro(car.nitroStock, car.nitroCharge, before);
      const frame = matchedVideoFrame(match, clock);
      if (sourceId === clock.sourceId) {
        updatePicker(run, clock);
        if (targetFrame === frame) return;
      }
      targetFrame = frame; fps = clock.fps; frameCount = clock.frames;
      const file = './api/replays/' + clock.sourceId + '/video';
      if (clock.sourceId !== sourceId) {
        if (!pair.isConnected) {
          pair.className = 'source-comparison-pair';
          stage.replaceWith(pair); modelFigure.replaceChildren(stage, modelStamp); pair.append(modelFigure, figure);
        }
        sourceId = clock.sourceId; presentedFrame = null;
        picker.hidden = true;
        loadInputs(sourceId);
        stamp.textContent = 'Loading Demonstration Original Clip…';
        listen.hidden = true;
        video.src = file;
      } else align();
    },
  };
}

export function referenceReadout(stage, repaint, getReplays, seek, describeModelNitro) {
  const bar = document.createElement('div');
  bar.className = 'reference-comparison';
  bar.hidden = true;
  bar.innerHTML = '<span><i class="model-line"></i>Model Horizontal Speed <b></b></span>' +
    '<span><i class="demo-line"></i>Demonstration Trace Speed <b></b></span><span class="line-deviation"></span>' +
    '<button type="button" class="button small" aria-pressed="false">Zoom Trace</button>';
  const [actual, target] = bar.querySelectorAll('b');
  const error = bar.querySelector('.line-deviation'), zoom = bar.querySelector('button');
  const source = getReplays && sourceComparison(stage, repaint, seek, describeModelNitro);
  if (source) bar.append(source.toggle);
  let local = false;
  zoom.onclick = () => {
    local = !local;
    zoom.setAttribute('aria-pressed', String(local));
    repaint();
  };
  stage.after(bar);
  return {
    get local() { return local; },
    get sourceOpen() { return source?.toggle.getAttribute('aria-pressed') === 'true'; },
    show(match, run, map, car) {
      let clock;
      if (match && source) {
        const catalog = getReplays() || [];
        const reference = catalog.find(r => r.videoClock && r.hash + ':' + r.videoClock.player === run.signature.referenceHash);
        const timing = reference?.videoClock;
        if (timing && timing.frames > 0 && timing.fps > 0 && timing.raceMs > 0 &&
            catalog.some(r => r.id === timing.sourceId && r.videoReference)) clock = timing;
      }
      source?.show(match, clock, run, car);
      zoom.hidden = !map;
      bar.hidden = !match || (!map && !clock);
      if (!match) return;
      actual.textContent = Math.round(match.actualSpeed) + ' km/h';
      target.textContent = Math.round(match.referenceSpeed) + ' km/h';
      error.textContent = 'Trace Deviation ' + match.deviation.toFixed(2) + ' m' + (match.inRange ? '' : ' · Demonstration End');
    },
  };
}
