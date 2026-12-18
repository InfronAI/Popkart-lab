import { atTime, keyMaskAt } from '../../public/controls.js';
import { referenceAt, referenceReadout } from '../../public/reference-map.js';
import { modelNitroLabel } from './effects.js';
import { vehicleAt } from './vehicle.js';
import { hudWidth, hudInset, makeNitroHud, makeRaceInstruments } from './instruments.js';

export { atTime };
export * from './effects.js';
export { vehicleAt, riderAt, cameraAt } from './vehicle.js';

export function createRaceView(canvas, notify = () => {}, blurButton = null, { getReplays, redraw, seek, liveKeyMask, fallbackPaint } = {}) {
  const graphics = document.createElement('canvas');
  graphics.className = 'game-graphics';
  graphics.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none';
  graphics.hidden = true;
  const hud = makeNitroHud(), instruments = makeRaceInstruments();
  const keyHud=document.createElement('div');
  keyHud.className='scene-key-hud'; keyHud.hidden=true; keyHud.setAttribute('role','img');
  const caption=document.createElement('span');
  const labels=['↑','↓','←','→','Shift','Ctrl','Space EX'];
  const actions=['Throttle','Brake','Turn Left','Turn Right','Drift','Nitro','EX ACCELERATION'];
  const keys=labels.map((label,i)=>{const key=document.createElement('kbd');key.textContent=label;key.title=actions[i];return key;});
  keyHud.append(caption,...keys);
  let lastKeys;
  function drawKeys(car,run,time) {
    const manual=liveKeyMask?.();
    const mask=manual ?? keyMaskAt(run,time);
    const showEx=Boolean((mask&64)||run?.signature?.action==='kart-ex-15-v1'||Number.isFinite(run?.controls?.exceedThresholdPct));
    const label=manual!=null?'Current input':run?.controls?.source==='video-hud'?'Estimated Keypress':run?.controls?.samples?.length?'Current input':'Sampled Keypress';
    keyHud.hidden=!car || mask==null;
    if(keyHud.hidden)return;
    const signature=mask+'/'+showEx+'/'+label;
    if(signature===lastKeys)return;
    lastKeys=signature; caption.textContent=label;keys[6].hidden=!showEx;
    keys.forEach((key,i)=>key.classList.toggle('held',Boolean(mask&(1<<i))));
    keyHud.setAttribute('aria-label',label+' · '+(actions.filter((_,i)=>mask&(1<<i)).join(' + ')||'Release all'));
  }
  canvas.after(graphics, instruments.layer, hud.layer, keyHud);
  let videoContext, videoOverlay;
  function drawVideoFrame(car, run) {
    if (!videoContext) return;
    const scene = graphics.hidden ? canvas : graphics;
    const { width, height } = videoContext.canvas;
    videoContext.drawImage(scene, 0, 0, width, height);
    if (!instruments.layer.hidden) videoContext.drawImage(instruments.layer, 0, 0, width, height);
    if (!hud.layer.hidden) {
      const scale = width / (canvas.clientWidth || width);
      videoContext.drawImage(hud.layer, width - (hudWidth + hudInset) * scale, hudInset * scale,
        hudWidth * scale, hudWidth * scale * hud.layer.height / hud.layer.width);
    }
    if (car) videoOverlay?.(videoContext, car, run);
  }
  let renderer = null,
    loading = null,
    activeId = null,
    available = false,
    readiness = Promise.resolve(),
    generation = 0,
    last = null,
    failed = false;
  hud.ready.then(() => { if (last) paint(...last); });
  let mode = 'follow', showBlur = false;
  if (blurButton) {
    showBlur = localStorage.getItem('kart-boost-blur') === 'on';
    function updateBlurButton() {
      blurButton.setAttribute('aria-pressed', String(showBlur));
      blurButton.textContent = 'NITRO MOTION BLUR' + (showBlur ? 'On' : 'Off');
    }
    updateBlurButton();
    blurButton.onclick = () => {
      showBlur = !showBlur;
      localStorage.setItem('kart-boost-blur', showBlur ? 'on' : 'off');
      updateBlurButton();
      if (last) paint(...last);
    };
  }
  const comparison = referenceReadout(canvas.parentElement, redraw || (() => { if (last) paint(...last); }), getReplays, seek, modelNitroLabel);
  function map(route, car, run, match) {
    const w = canvas.clientWidth,
      h = canvas.clientHeight;
    if (!w || !h) return;
    const dpr = Math.min(devicePixelRatio, 2);
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    const c = canvas.getContext('2d');
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.fillStyle = '#192722';
    c.fillRect(0, 0, w, h);
    c.strokeStyle = '#293a31';
    c.lineWidth = 0.55;
    c.beginPath();
    for (let k = 0; k < w; k += 28) {
      c.moveTo(k, 0);
      c.lineTo(k, h);
    }
    for (let k = 0; k < h; k += 28) {
      c.moveTo(0, k);
      c.lineTo(w, k);
    }
    c.stroke();
    if (!route?.length) return;
    const xs = route.map((p) => p[0]),
      zs = route.map((p) => p[1]),
      minX = Math.min(...xs),
      maxX = Math.max(...xs),
      minZ = Math.min(...zs),
      maxZ = Math.max(...zs);
    // Compare the two positions at the same physical tick between drawn frames.
    const pose = match && run.poses?.[atTime(run.poses, match.sampleTime)];
    const x = pose?.[1] ?? car?.x, z = pose?.[2] ?? car?.z;
    const zoom = match && comparison.local;
    const scale = zoom ? Math.min(w, h) / Math.max(80, match.deviation * 1.6) :
      Math.min((w - 70) / (maxX - minX || 1), (h - 48) / (maxZ - minZ || 1));
    const cx = zoom ? (x + match.x) / 2 : (minX + maxX) / 2;
    const cz = zoom ? (z + match.z) / 2 : (minZ + maxZ) / 2;
    const X = x => (x - cx) * scale + w / 2, Z = z => (z - cz) * scale + h / 2;
    const line = (points, width, color) => {
      c.beginPath();
      for (const [i, p] of points.entries()) {
        if (i) c.lineTo(X(p[0]), Z(p[1]));
        else c.moveTo(X(p[0]), Z(p[1]));
      }
      c.strokeStyle = color;
      c.lineWidth = width;
      c.lineJoin = 'round';
      c.stroke();
    };
    line([...route, route[0]], 7, '#64776c');
    line([...route, route[0]], 3, '#2e4438');
    if (match) {
      const first = zoom ? Math.max(0, atTime(match.points, match.time - 10000, 2)) : 0;
      const end = zoom ? Math.min(match.points.length, atTime(match.points, match.time + 10000, 2) + 2) : match.points.length;
      c.setLineDash([5, 4]);
      line(match.points.slice(first, end), 2, '#64ccff');
      c.setLineDash([]);
    }
    if (car) {
      const start = match && !zoom ? 0 : Math.max(0, car.frameIndex - 70);
      const trace = run.frames.slice(start, car.frameIndex + 1).map(f => [f[1], f[2]]);
      trace.push([x, z]);
      line(
        trace,
        2,
        '#b5e778',
      );
      if (match) {
        line([[x, z], [match.x, match.z]], 1.5, '#e1edf3');
        c.beginPath();
        c.arc(X(match.x), Z(match.z), 5, 0, 2 * Math.PI);
        c.strokeStyle = '#64ccff'; c.lineWidth = 2; c.stroke();
      }
      c.save();
      c.translate(X(x), Z(z));
      c.rotate(-car.heading);
      if (car.effect) {
        c.fillStyle = '#56d9ff';
        c.beginPath();
        c.moveTo(-3, -4);
        c.lineTo(0, -14);
        c.lineTo(3, -4);
        c.fill();
      }
      c.beginPath();
      c.moveTo(0, 7);
      c.lineTo(-4, -4);
      c.lineTo(4, -4);
      c.closePath();
      c.fillStyle = '#d4ff70';
      c.fill();
      c.restore();
    }
  }
  function paint(track, run, time, rearDetail = false) {
    last = [track, run, time, rearDetail];
    const route = run?.route || track?.route,
      car = vehicleAt(run, time, route);
    const vehicleId = run?.signature?.vehicleId;
    const key = track?.id + '/' + vehicleId;
    if (key !== activeId) {
      activeId = key;
      available = false;
      const token = ++generation;
      if (!failed && track?.id && vehicleId) {
        loading ??= import('../../public/race-assets/view.js')
          .then((m) => m.makeRenderer(graphics))
          .catch((e) => {
            failed = true;
            throw e;
          });
        readiness = loading
          .then(async (r) => {
            if (token !== generation) return;
            renderer = r;
            await r.track(track.id, vehicleId);
            if (token === generation) {
              available = true;
              if (last) paint(...last);
            }
          })
          .catch(() => {
            if (token === generation) notify('3D View Unavailable, Full Track View Shown');
          });
      }
    }
    let drew3d = false;
    if (mode === 'follow' && available && renderer) {
      try {
        drew3d = Boolean(renderer.draw(car, run, showBlur, rearDetail));
      } catch (err) {
        console.error('[raceView] 3D render failed, falling back to 2D map:', err);
        drew3d = false;
      }
    }
    graphics.hidden = !drew3d;
    if (blurButton) blurButton.hidden = graphics.hidden || !renderer?.supportsBlur;
    const match = car ? referenceAt(run, time) : null;
    comparison.show(match, run, graphics.hidden, car);
    if (graphics.hidden) {
      if (fallbackPaint) fallbackPaint(canvas, car, run);
      else map(route, car, run, match);
    }
    const instrumentCar = run?.controls?.source === 'ksv' ? null : car;
    instruments.draw(graphics.hidden ? null : instrumentCar, run, route, canvas.clientWidth, canvas.clientHeight);
    hud.draw(instrumentCar, vehicleId); drawKeys(car,run,time); drawVideoFrame(car, run);
    return car;
  }
  return {
    paint,
    ready: () => Promise.all([readiness, hud.ready]),
    is3D: () => !graphics.hidden,
    showingSource: () => comparison.sourceOpen,
    captureStream(fps, overlay) {
      if (last) paint(...last);
      const scene = graphics.hidden ? canvas : graphics, video = document.createElement('canvas');
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const sw = scene.width > 2 ? scene.width : Math.round((canvas.clientWidth || 960) * dpr);
      const sh = scene.height > 2 ? scene.height : Math.round((canvas.clientHeight || 540) * dpr);
      video.width = Math.max(2, 2 * Math.round(sw / 2));
      video.height = Math.max(2, 2 * Math.round(sh / 2));
      videoOverlay = overlay;
      videoContext = video.getContext('2d', { alpha: false });
      if (last) paint(...last);
      return video.captureStream(fps);
    },
    stopCapture() { videoContext = videoOverlay = undefined; },
    setMode(value) {
      mode = value;
      if (last) paint(...last);
    },
  };
}

// A fast training worker advances several simulated seconds per publication.
// Keep the drawn interval inside the received decision trace and never extrapolate.
export function liveWindow(previous, incoming, clock, paced) {
  const edge = incoming.frames.at(-1)?.[0] ?? 0,
    first = incoming.frames[0]?.[0] ?? 0;
  const oldest = Math.max(first, incoming.decisions?.[0]?.timeMs ?? first);
  const sameEpisode = previous?.liveId === incoming.liveId && clock <= edge;
  const from = Math.min(edge, Math.max(oldest, edge - (paced ? 420 : 1400), sameEpisode ? clock : 0));
  return { from, speed: paced ? 1 : Math.max(1, (edge - from) / 690) };
}
