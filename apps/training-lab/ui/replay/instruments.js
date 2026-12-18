import { atTime } from '../../public/controls.js';

// Paint the same transparent HUD layer on the page and in recorded video.
const hudWidth = 120, hudInset = 10;
let slotAssets;
async function loadSlotAssets() {
  const base = new URL('./race-assets/', import.meta.url);
  const res = await fetch(new URL('nitro-hud.json', base));
  if (!res.ok) throw Error('Missing Nitro Slot Resource');
  const { frames, capacities, images } = await res.json();
  const loaded = await Promise.all(Object.entries(images).map(async ([key, file]) => {
    const image = new Image();
    image.src = new URL(file, base);
    await image.decode();
    return [key, image];
  }));
  return { frames, capacities, images: Object.fromEntries(loaded) };
}
function makeNitroHud() {
  const layer = document.createElement('canvas');
  layer.className = 'nitro-inventory'; layer.setAttribute('role', 'img');
  layer.style.cssText = `position:absolute;inset:${hudInset}px ${hudInset}px auto auto;width:${hudWidth}px;height:54px;pointer-events:none`;
  layer.hidden = true;
  const ctx = layer.getContext('2d');
  let previous, assets;
  slotAssets ??= loadSlotAssets().catch(() => null);
  const ready = slotAssets.then(value => { assets = value; });
  function draw(car, vehicleId) {
    layer.hidden = !car;
    if (!car) return;
    const stock = car.nitroStock, charge = car.displayChargePct ?? car.nitroCharge, scale = Math.min(devicePixelRatio || 1, 3);
    const fromVideo = car.displayChargePct != null, caption = fromVideo ? 'Display Nitro' : 'Charge';
    const capacity = assets?.capacities[vehicleId];
    const slots = car.nitroSlots ?? (Number.isInteger(stock) && capacity >= stock
      ? Array.from({ length: capacity }, (_, i) => i < stock ? 6 : -1) : null);
    const showSlots = assets && slots?.length > 0 && slots.every(id => id === -1 || assets.images[id]);
    const extra = showSlots ? 33 : 0, hudHeight = 54 + extra;
    const key = [stock, charge, caption, scale, !!car.nitroSlots, showSlots ? slots.join(',') : ''].join('/');
    if (key === previous) return;
    previous = key;
    layer.style.height = hudHeight + 'px';
    layer.width = Math.round(hudWidth * scale); layer.height = Math.round(hudHeight * scale);
    ctx.setTransform(layer.width / hudWidth, 0, 0, layer.height / hudHeight, 0, 0);
    const count = stock == null ? '—' : '×' + stock;
    const percent = charge == null ? '—' : charge + '%';
    const label = 'Nitro stock ' + (stock ?? 'Not recorded') + ', ' + caption + ' ' + percent;
    const slotText = showSlots ? slots.map((id, i) => (i === 0 ? 'Current Slot' : 'Reserve Slot' + i) +
      (id === -1 ? 'Empty' : id === 14 ? 'Team Nitro' : 'Normal Nitro')).join(', ') : '';
    const description = slotText ? label + ', ' + (car.nitroSlots ? '' : 'By Count Indicated,') + slotText : label;
    layer.setAttribute('aria-label', description); layer.textContent = description;
    ctx.fillStyle = 'rgba(15, 25, 29, 0.91)';
    ctx.beginPath(); ctx.roundRect(0, 0, hudWidth, hudHeight, 6); ctx.fill();
    ctx.fillStyle = '#f5f8f8'; ctx.font = '600 13px system-ui'; ctx.fillText('Nitro stock', 9, 20);
    ctx.textAlign = 'right'; ctx.fillStyle = stock > 0 ? '#d5f778' : '#e3e9e9';
    ctx.font = 'bold 20px system-ui'; ctx.fillText(count, hudWidth - 9, 21);
    if (showSlots) {
      // The next usable slot is the larger, rightmost frame in the client.
      const unit = Math.min(31, (hudWidth - 18) / slots.length - 2);
      let right = hudWidth - 9;
      for (const [i, id] of slots.entries()) {
        const { crop, inset } = assets.frames[i === 0 ? 0 : 1];
        const size = unit * crop[2] / assets.frames[0].crop[2], pad = inset * size / crop[2];
        const x = right - size, y = 25;
        ctx.drawImage(assets.images.frame, ...crop, x, y, size, size);
        if (assets.images[id]) ctx.drawImage(assets.images[id], x + pad, y + pad, size - 2*pad, size - 2*pad);
        right = x - 2;
      }
      ctx.translate(0, extra);
    }
    ctx.font = '12px system-ui'; ctx.fillStyle = '#d6e2e4'; ctx.fillText(percent, hudWidth - 9, 39);
    ctx.textAlign = 'left'; ctx.fillText(caption, 9, 39);
    ctx.fillStyle = '#45565a'; ctx.fillRect(9, 45, hudWidth - 18, 4);
    ctx.fillStyle = fromVideo ? '#ffbf48' : '#6ed9e4';
    ctx.fillRect(9, 45, (hudWidth - 18) * (charge ?? 0) / 100, 4);
  }
  return { layer, draw, ready };
}
// The inset follows the direction of travel. The arrow follows the chassis,
// so a drift keeps its visible slip angle even when scrubbing a replay.
function makeRaceInstruments() {
  const layer = document.createElement('canvas'), ctx = layer.getContext('2d');
  layer.className = 'race-instruments';
  layer.setAttribute('aria-hidden', 'true');
  layer.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none';
  const paths = new WeakMap();
  function draw(car, run, route, w, h) {
    layer.hidden = !car || !w || !h;
    if (layer.hidden) return;
    const dpr = Math.min(devicePixelRatio || 1, 2);
    if (layer.width !== Math.round(w * dpr) || layer.height !== Math.round(h * dpr)) {
      layer.width = Math.round(w * dpr); layer.height = Math.round(h * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    if (route?.length && h >= 150) {
      let path = paths.get(route);
      if (!path) {
        path = new Path2D();
        path.moveTo(route[0][0], route[0][1]);
        for (const p of route.slice(1)) path.lineTo(p[0], p[1]);
        path.closePath(); paths.set(route, path);
      }
      const rows = run.poses?.length ? run.poses : run.frames;
      const prev = rows[Math.max(0, atTime(rows, car.time - 250))];
      const dx = car.x - prev[1], dz = car.z - prev[2];
      const movingForward = dx * Math.sin(car.heading) + dz * Math.cos(car.heading) > 0;
      const course = movingForward && Math.hypot(dx, dz) > 1.5 ? Math.atan2(dx, dz) : car.heading;
      const radius = Math.min(w * 0.095, h * 0.16, 95);
      ctx.save(); ctx.translate(w - radius - w * 0.023, h * 0.53);
      ctx.beginPath(); ctx.arc(0, 0, radius, 0, 2 * Math.PI); ctx.clip();
      ctx.fillStyle = 'rgba(15, 26, 36, 0.20)'; ctx.fill();
      ctx.save();
      const scale = radius / 114;
      const c = Math.cos(course) * scale, s = Math.sin(course) * scale;
      ctx.transform(-c, -s, s, -c, 0, 0);
      ctx.translate(-car.x, -car.z);
      ctx.lineJoin = 'round'; ctx.strokeStyle = 'rgba(21,33,44,.66)'; ctx.lineWidth = 15;
      ctx.stroke(path);
      ctx.strokeStyle = 'rgba(241,248,255,.9)'; ctx.lineWidth = 10; ctx.stroke(path);
      ctx.restore();
      ctx.rotate(course - car.heading); ctx.scale(radius / 55, radius / 55);
      ctx.beginPath(); ctx.moveTo(0, -9); ctx.lineTo(6, 6); ctx.lineTo(0, 3); ctx.lineTo(-6, 6); ctx.closePath();
      ctx.strokeStyle = '#341d22'; ctx.lineWidth = 2; ctx.stroke(); ctx.fillStyle = '#ff624a'; ctx.fill();
      ctx.restore();
    }
    const size = Math.min(1.4, w / 610, h / 335), speed = Math.round(car.speed);
    ctx.save(); ctx.translate(w / 2, h - 6 * size); ctx.scale(size, size);
    if (Number.isFinite(car.exceedPct)) {
      const active = car.exceedStartMs != null;
      ctx.fillStyle = 'rgba(13,26,41,.88)'; ctx.fillRect(-59, -43, 118, 11);
      ctx.fillStyle = active ? '#ff9490' : '#e6edf4';
      ctx.font = 'bold 9px system-ui'; ctx.textAlign = 'left'; ctx.fillText('EX', -56, -34);
      ctx.fillStyle = '#405267'; ctx.fillRect(-39, -40, 95, 5);
      ctx.fillStyle = active ? '#ff8a80' : '#f2f5fa';
      ctx.fillRect(-39, -40, 95 * Math.min(100, Math.max(0, car.exceedPct)) / 100, 5);
    }
    ctx.beginPath(); ctx.moveTo(-62, 0); ctx.lineTo(-69, -12); ctx.lineTo(-59, -31);
    ctx.lineTo(59, -31); ctx.lineTo(69, -12); ctx.lineTo(62, 0); ctx.closePath();
    ctx.fillStyle = 'rgba(13,26,41,.87)'; ctx.fill(); ctx.strokeStyle = '#81b6d4'; ctx.lineWidth = 1.25; ctx.stroke();
    ctx.textAlign = 'right'; ctx.fillStyle = car.effect ? '#b3f6ff' : '#f2f8ff';
    ctx.font = 'italic bold 28px ui-monospace, monospace'; ctx.fillText(String(speed), 18, -6);
    ctx.textAlign = 'left'; ctx.fillStyle = '#cfdfeb'; ctx.font = 'bold 10px system-ui'; ctx.fillText('km/h', 23, -7);
    ctx.fillStyle = '#3c5b6c'; ctx.fillRect(-52, -2.5, 104, 2);
    ctx.fillStyle = car.effect ? '#ffb45b' : '#65d8ff'; ctx.fillRect(-52, -2.5, Math.min(1, Math.max(0, speed / 350)) * 104, 2);
    ctx.restore();
  }
  return { layer, draw };
}

export { hudWidth, hudInset, makeNitroHud, makeRaceInstruments };
