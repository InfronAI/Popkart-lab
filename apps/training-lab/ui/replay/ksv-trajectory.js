// Imported KSV poses use the same wire axes and quaternion order as native replay poses.
export function trajectoryRun(dataset, player) {
  const poses = [];
  for (const frame of player.frames) {
    if (frame.length < 9 || !frame.every(Number.isFinite)) throw Error('Recording Contains Invalid Pose');
    const previous = poses.at(-1);
    if (previous && frame[0] < previous[0]) throw Error('Recording Timestamp Order Abnormal');
    if (previous && frame[0] === previous[0]) poses.pop(); // Last zero-time stamp replaces the old origin sentinel.
    const pose = [...frame];
    if (!Math.hypot(...pose.slice(4, 8))) pose.splice(4, 4, ...(poses.at(-1)?.slice(4, 8) ?? [1, 0, 0, 0]));
    poses.push(pose);
  }
  if (!poses.length) throw Error('This Racer Has No Playable Trajectory');
  if (poses[0][0] > 0) poses.unshift([0, ...poses[0].slice(1)]);
  const frames = poses.map(([t, x, z, y], i) => {
    const previous = poses[Math.max(0, i - 1)];
    const speed = t > previous[0] ? 3600 * Math.hypot(x-previous[1], z-previous[2], y-previous[3]) / (t-previous[0]) : 0;
    return [t, x, z, y, speed];
  });
  return { poses, frames, controls:{source:'ksv'}, signature:{trackId:dataset.trackId,vehicleId:player.kart},
    result:{timeMs:poses.at(-1)[0]} };
}

// An oblique projection keeps elevation visible even without track assets or WebGL.
export function trajectoryOverview(canvas, car, run) {
  const w=canvas.clientWidth, h=canvas.clientHeight;
  if (!w || !h || !car) return;
  const dpr=Math.min(devicePixelRatio || 1,2);
  if (canvas.width!==Math.round(w*dpr) || canvas.height!==Math.round(h*dpr)) {
    canvas.width=Math.round(w*dpr); canvas.height=Math.round(h*dpr);
  }
  const ctx=canvas.getContext('2d');
  const project=(x,y,z)=>[(x-z)*0.7071,(x+z)*0.32-y*0.89];
  if (!run.overview) {
    const path=new Path2D();
    let minX=Infinity,maxX=-Infinity,minY=Infinity,maxY=-Infinity;
    for (const [i,p] of run.poses.entries()) {
      const [x,y]=project(p[1],p[3],p[2]);
      minX=Math.min(minX,x); maxX=Math.max(maxX,x); minY=Math.min(minY,y); maxY=Math.max(maxY,y);
      if (i) path.lineTo(x,y); else path.moveTo(x,y);
    }
    run.overview={path,minX,maxX,minY,maxY};
  }
  const {path,minX,maxX,minY,maxY}=run.overview;
  const scale=Math.min((w-32)/(maxX-minX||1),(h-32)/(maxY-minY||1));
  ctx.setTransform(dpr,0,0,dpr,0,0); ctx.fillStyle='#152025'; ctx.fillRect(0,0,w,h);
  ctx.translate(w/2,h/2); ctx.scale(scale,scale); ctx.translate(-(minX+maxX)/2,-(minY+maxY)/2);
  ctx.lineWidth=3/scale; ctx.strokeStyle='#7797a7'; ctx.stroke(path);
  const [x,y]=project(car.x,car.y,car.z);
  ctx.fillStyle='#d5f778'; ctx.beginPath(); ctx.arc(x,y,5/scale,0,2*Math.PI); ctx.fill();
}
