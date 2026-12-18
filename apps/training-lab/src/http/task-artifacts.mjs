import path from 'node:path';
import { createHash } from 'node:crypto';
import { existsSync, createReadStream, readFileSync } from 'node:fs';
import { taskDir, readJson } from '../storage.mjs';
import { exportSimulationKsv } from '../replays.mjs';
import { buildKartwebTrajectory, buildExportFilename } from '../kartweb-export.mjs';
import { json } from './json.mjs';
import { restoreReplayReadings } from '../nitro-inventory.mjs';
import { cameraFromPoses } from '../rendering/replay-camera.mjs';
import { controlDocument, controlsCsv, policyReplay } from '../../public/controls.js';

function replayFile(id, kind) {
  const requested = path.join(taskDir(id), kind + '-replay.json');
  return kind === 'latest' && !existsSync(requested) ? path.join(taskDir(id), 'live-replay.json') : requested;
}

export function createTaskArtifactHandler() {
  const legacyCameras = new Map(), legacyReadings = new Map();
  return async function serveTaskArtifact(res, url, task, action) {
    const kind = url.searchParams.get('kind') === 'best' ? 'best' : 'latest';
    if (action === 'exceedcollisions') {
      const report = readJson(path.join(taskDir(task.id), 'exceed-collisions.json'), null);
      if (report?.taskId !== task.id) return json(res, { error: 'No EX collision comparison for this task' }, 404);
      return json(res, report);
    }
    if (action === 'driftstudy') {
      const study = readJson(path.join(taskDir(task.id), 'drift-study.json'), null);
      return study?.taskId === task.id ? json(res, study) : json(res, { error: 'No drift guidance comparison experiment for this task.' }, 404);
    }
    if (['studyreplay','collisionreplay'].includes(action)) {
      const hash = url.searchParams.get('trace');
      if (!hash || !/^[0-9a-f]{64}$/.test(hash)) return json(res, { error: 'Invalid replay ID.' }, 400);
      const collision = action === 'collisionreplay';
      const study = readJson(path.join(taskDir(task.id), collision ? 'exceed-collisions.json' : 'drift-study.json'), null);
      const listed = study?.taskId === task.id && (collision ? (study.episodes.some(e => e.trace === hash) ||
        [...(study.braking?.races || []), ...(study.braking?.lapValidation?.examples || [])].some(r => r.exits?.some(w => w.original.hash === hash || w.adjusted.hash === hash || w.isolated?.hash === hash))) :
        study.checkpoints.some(entry => entry.arms.some(arm => arm.episodes.some(episode => episode.trace?.hash === hash)) ||
          entry.cueWindow?.pairs.some(pair => pair.off.trace === hash)));
      const file = path.join(taskDir(task.id), 'study-replays', hash + '.json.gz');
      if (!listed || !existsSync(file)) return json(res, { error: 'No corresponding replay for this comparison report.' }, 404);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Encoding': 'gzip' });
      createReadStream(file).on('error', () => res.destroy()).pipe(res); return;
    }
    if (action === 'actions') {
      const file = replayFile(task.id, kind);
      if (!existsSync(file)) return json(res, { error: 'No keypress records yet, please train or run model trial first.' }, 404);
      const replay = readJson(file);
      let document;
      try { document = controlDocument(replay, { taskId: task.id, replayKind: kind }); }
      catch (e) { return json(res, { error: e.message }, 409); }
      const csv = url.searchParams.get('format') === 'csv';
      const filename = buildExportFilename(replay, `-actions.${csv ? 'csv' : 'json'}`, `${task.id}-${kind}`);
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      if (!csv) return json(res, document);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      return res.end(controlsCsv(document));
    }
    if (action === 'trajectory') {
      const file = replayFile(task.id, kind);
      if (!existsSync(file)) return json(res, { error: 'No exportable trajectory records yet, please complete one round of training or evaluation first.' }, 404);
      const source = readFileSync(file), version = createHash('sha256').update(source).digest('hex');
      if (url.searchParams.has('version') && url.searchParams.get('version') !== version)
        return json(res, { error: 'This run record has been replaced by a new trial, please reopen task results to export trajectory.' }, 409);
      const replay = JSON.parse(source);
      let doc;
      try {
        doc = buildKartwebTrajectory(replay, {
          generator: 'popkart-lab',
          context: { taskId: task.id, replayKind: kind },
        });
      } catch (e) { return json(res, { error: e.message }, 409); }
      const filename = buildExportFilename(replay, '.trajectory.json', `${task.id}-${kind}`);
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      return json(res, doc);
    }
    if (action === 'ksv') {
      const file = replayFile(task.id, kind);
      if (!existsSync(file)) return json(res, { error: 'No exportable actual trajectory yet, please complete one round of training or evaluation first.' }, 404);
      const source = readFileSync(file), version = createHash('sha256').update(source).digest('hex');
      if (url.searchParams.has('version') && url.searchParams.get('version') !== version)
        return json(res, { error: 'This run record has been replaced by a new trial, please reopen task results to export video. Current keypress JSON / CSV still corresponds to this run on the page.' }, 409);
      const replay = JSON.parse(source);
      const bytes = exportSimulationKsv(replay);
      const filename = buildExportFilename(replay, '.ksv', `${task.id}-${kind}`);
      res.writeHead(200, { 'Content-Type': 'application/octet-stream',
        'Content-Disposition': `attachment; filename="${filename}"` });
      return res.end(bytes);
    }
    if (['model', 'replay', 'log'].includes(action)) {
      const name = action === 'model' ? `${kind}.json` : action === 'replay' ? path.basename(replayFile(task.id, kind)) : 'episodes.jsonl';
      const file = path.join(taskDir(task.id), name);
      if (!existsSync(file)) return json(res, { error: kind === 'best' ? 'No complete best finish record.' : 'File not generated yet, please wait for one round of training or evaluation.' }, 404);
      res.setHeader('Content-Type', action === 'log' ? 'application/x-ndjson' : 'application/json');
      if (action !== 'replay' || url.searchParams.get('download')) res.setHeader('Content-Disposition', `attachment; filename="${task.id}-${name}"`);
      if (action === 'replay') {
        const bytes = readFileSync(file);
        const replay = JSON.parse(bytes);
        replay.artifactId = createHash('sha256').update(bytes).digest('hex');
        const wantCamera = url.searchParams.get('camera') === '1';
        const needCamera = wantCamera && (!replay.camera || replay.camera.source === 'replay-poses');
        const needCameraEffects = wantCamera && (!replay.air || !replay.blurTransitions || !replay.boosterStates);
        const needNitro = url.searchParams.get('inventory') === '1' && (!replay.nitroInventory || !replay.exceedGauge);
        const needDual = url.searchParams.get('inventory') === '1' && !replay.dualWindow;
        const usesToRestore = url.searchParams.get('inventory') === '1' ? replay.controls?.commands?.filter(c =>
          c.kind === 'use-item-or-booster' && (!Number.isInteger(c.stockBefore) || !Number.isInteger(c.stockAfter))) : null;
        const needReference = url.searchParams.get('reference') === '1' && task.config.referenceId && !replay.referenceComparison;
        const needRewards = url.searchParams.get('rewards') === '1' && replay.decisions?.some(d => !d.rewardParts);
        const needSounds = url.searchParams.get('sounds') === '1' && (!replay.collisionSounds || !replay.boostSounds || !replay.landingContacts || !replay.chargerStates);
        const needWheels = url.searchParams.get('wheels') === '1' && (!replay.wheels || !replay.driftInputs || !replay.riderMotion || !replay.chargerStates);
        if ((needCamera || needCameraEffects || needNitro || needDual || usesToRestore?.length || needReference || needRewards || needSounds || needWheels) && replay.controls?.complete) {
          const id = task.id + '/' + replay.artifactId;
          if (!legacyReadings.has(id)) {
            if (legacyReadings.size >= 8) legacyReadings.delete(legacyReadings.keys().next().value);
            legacyReadings.set(id, restoreReplayReadings(replay, task.config).catch(() => null));
          }
          const readings = await legacyReadings.get(id);
          if (needCamera && readings) replay.camera = { ...readings.camera, source: 'physics-resimulation' };
          if (needCameraEffects && readings) {
            replay.air ??= readings.air;
            replay.blurTransitions ??= readings.blurTransitions;
            replay.boosterStates ??= readings.boosterStates;
          }
          if (needReference && readings?.referenceComparison) replay.referenceComparison = readings.referenceComparison;
          if (needWheels && readings) {
            replay.chargerStates ??= readings.chargerStates;
            replay.wheels ??= readings.wheels;
            replay.riderMotion ??= readings.riderMotion;
            replay.driftInputs ??= readings.driftInputs;
          }
          if (readings && usesToRestore?.length)
            for (const command of usesToRestore) Object.assign(command, readings.usesByTime.get(command.timeMs));
          if (needSounds && readings) {
            replay.chargerStates ??= readings.chargerStates;
            replay.collisionSounds ??= readings.collisionSounds;
            replay.landingContacts ??= readings.landingContacts;
            replay.boostSounds ??= readings.boostSounds;
          }
          if (needDual && readings) replay.dualWindow = readings.dualWindow;
          if (needNitro && readings) {
            replay.nitroInventory ??= readings.nitroInventory;
            replay.exceedGauge ??= readings.exceedGauge;
          }
          if (needRewards && readings?.rewards)
            replay.decisions.forEach((decision, i) => { decision.rewardParts ??= readings.rewards[i]; });
        }
        if (wantCamera && !replay.camera && replay.poses?.length) {
          if (!legacyCameras.has(replay.artifactId)) {
            const camera = await cameraFromPoses(replay.poses);
            if (legacyCameras.size >= 4) legacyCameras.delete(legacyCameras.keys().next().value);
            legacyCameras.set(replay.artifactId, camera);
          }
          replay.camera = legacyCameras.get(replay.artifactId);
        }
        return json(res, policyReplay(replay));
      }
      createReadStream(file).on('error', () => res.destroy()).pipe(res); return;
    }
    return json(res, { error: 'Address not found' }, 404);
  };
}
