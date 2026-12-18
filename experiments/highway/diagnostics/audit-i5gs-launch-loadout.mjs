import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream, readFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { RhoReader } from '../../../KartSim/client/src/codecs/rho.ts';
import { Rho5Reader } from '../../../KartSim/client/src/codecs/rho5.ts';
import { x1 as parseXml, s2 as parseBml } from '../../../KartSim/client/src/generated/formats.js';
import { e6 as tuneSpec, Hf0 as factoryOptions, Jl as partValue, LI as applyFlyingPet } from '../../../KartSim/client/src/generated/library.js';
import { h6 as finalizeSpec } from '../../../KartSim/client/src/generated/vehicle.js';
import { bundledVehicleSpecCatalog } from '../../../KartSim/client/src/physics/bundled.ts';
import { decodeArchiveIndex } from '../../../KartSim/client/src/resources/archive-index.ts';
import { overlayItemTable, parseItemDefinitions } from '../../../KartSim/client/src/resources/item-table.ts';
import { parseResourceManifest } from '../../../KartSim/client/src/resources/manifest.ts';
import { decodeReplayFile, replayDir } from '../../../apps/training-lab/src/replays.mjs';
import { atomicJson, readJson } from '../../../apps/training-lab/src/storage.mjs';
import { hash, id, rider } from '../core/i5gs-demonstration.mjs';

const [output, onsetPath] = process.argv.slice(2);
assert.ok(output && onsetPath, 'Usage: audit-i5gs-launch-loadout outputJSON start_fit.json');
const onset = readJson(onsetPath);
assert.equal(onset.referenceHash, hash);
const { recording } = decodeReplayFile(readFileSync(replayDir(id) + '/original.ksv'));
const equipment = recording.players[0].equipment;
assert.equal(equipment.kart, rider.kart);
assert.equal(recording.speed, 7);

const kartSim = new URL('../../../KartSim/', import.meta.url);
const cache = new URL('../../../.scene-cache/', import.meta.url);
const meta = new URL('mirror/__p3553/', kartSim);
const manifest = parseResourceManifest(readJson(new URL('resources', meta)), 'p3553');
const index = await decodeArchiveIndex(
  Readable.toWeb(createReadStream(new URL('archive-index', meta))), manifest,
);
const loadPart = new Map();
const records = new Map();
const run = promisify(execFile);
async function verifiedCache(name) {
  const bytes = readFileSync(new URL(name, cache));
  const { stdout } = await run('git', ['show', 'HEAD:mirror/p3553/' + name], { cwd: kartSim });
  const expected = stdout.match(/oid sha256:([a-f0-9]{64})/)?.[1];
  assert.equal(createHash('sha256').update(bytes).digest('hex'), expected, name);
  return bytes;
}
for (const pack of index.rho5) {
  const reader = new Rho5Reader(pack, pack.parts.map(({ name, size }) => ({
    name, size, slice(start, end) {
      if (!loadPart.has(name)) loadPart.set(name, verifiedCache(name));
      return { async arrayBuffer() { return Uint8Array.from((await loadPart.get(name)).subarray(start, end)).buffer; } };
    },
  })));
  for (const record of reader.files) records.set(record.path.toLowerCase(), () => reader.readRecord(record));
}
async function asset(path) {
  const open = records.get(path.toLowerCase());
  assert.ok(open, path);
  const bytes = await open();
  return { path, hash: createHash('sha256').update(bytes).digest('hex'), root: parseXml(bytes).root };
}
const [common, regional] = await Promise.all([asset('etc_/itemTable.kml'), asset('etc_/itemTable@cn.xml')]);
const items = parseItemDefinitions(overlayItemTable(common.root.children, regional.root.children, () => true));
const item = items.find(row => row.kind === 'kart' && row.itemId === equipment.kart);
assert.ok(item);
assert.equal(item.engineGrade, 9);
const root = 'kart_/' + item.internalId + '/';
const localized = root + 'param@cn.xml';
const bodyResource = await asset(records.has(localized.toLowerCase()) ? localized : root + 'param.xml');
const body = bodyResource.root.name === 'BodyParam'
  ? bodyResource.root : bodyResource.root.children.find(node => node.name === 'BodyParam');
assert.ok(body);
const bodyFields = Object.fromEntries(body.attributes.map(({ name, value }) => [name, value]));
const catalog = bundledVehicleSpecCatalog();
const { spec, source } = catalog.lookup(equipment.kart, recording.speed);
const fields = ['mass', 'forwardAccel', 'startForwardAccelSpeed', 'startBoosterTimeSpeed', 'boostAccelFactor',
  'transAccelFactor', 'dragFactor', 'driftEscapeForce', 'normalBoosterTime'];
const pick = row => Object.fromEntries(fields.map(key => [key, row[key]]));
const mode = 'CN Server';
const states = { stock: {} };
const parts = ['engine', 'wheel', 'handle', 'booster'];
for (const [i, slot] of parts.entries()) {
  if (spec.partsLocks[i]) continue;
  for (let itemId = 1; itemId <= 30; itemId++) {
    states[slot + '-' + itemId] = { [slot]: { family: 'xun', slot, itemId, grade: 1, value: partValue(itemId) } };
  }
}
for (let id = 1; id <= 9; id++) {
  const others = [1, 2, 3].filter(other => other !== id).slice(0, 2);
  states['skill-' + id] = { progression: { kind: 'xun', level: 5,
    skills: [{ id, points: 5 }, ...others.map(id => ({ id, points: 0 }))] } };
}
for (const option of factoryOptions) {
  const others = factoryOptions.filter(row => row.id !== option.id).slice(0, 2);
  states['factory-' + option.id] = { factory: { active: true, abilities: [option.id, ...others.map(row => row.id)] } };
}
for (let exceedType = 1; exceedType <= 10; exceedType++) states['exceed-' + exceedType] = { exceedType };
const garage = Object.fromEntries(Object.entries(states).map(([name, build]) => [name,
  pick(finalizeSpec(tuneSpec(spec, item.engineGrade, build, recording.speed), mode, recording.speed))]));
const speedTypes = Array.from({ length: 9 }, (_, n) => {
  const found = catalog.lookup(equipment.kart, n);
  return { speed: n, source: found.source, ...pick(finalizeSpec(found.spec, mode, n)) };
});
const emptyPet = { stats: Object.fromEntries([
  'dragFactor', 'forwardAccel', 'driftEscapeForce', 'cornerDrawFactor', 'normalBoosterTime',
  'itemBoosterTime', 'teamBoosterTime', 'startForwardAccelItem', 'startForwardAccelSpeed',
].map(key => [key, 0])) };
const throughPetPath = pick(applyFlyingPet(spec, item.engineGrade, {}, recording.speed, { body }, emptyPet,
  value => finalizeSpec(value, mode, recording.speed)));
const fittedThrust = Math.fround(spec.startForwardAccelSpeed * onset.results.thrustOnly.magnitude);
const possiblePetCatalogMatches = [equipment.equ11, equipment.equ12]
  .map(itemId => ({ itemId, matches: items.filter(row => row.kind === 'flyingPet' && row.itemId === itemId)
    .map(({ internalId }) => internalId) }));
const petRecords = [];
const petFields = {
  DragFactor: 'dragFactor', ForwardAccelForce: 'forwardAccel', DriftEscapeForce: 'driftEscapeForce',
  CornerDrawFactor: 'cornerDrawFactor', NormalBoosterTime: 'normalBoosterTime',
  ItemBoosterTime: 'itemBoosterTime', TeamBoosterTime: 'teamBoosterTime',
  StartForwardAccelItem: 'startForwardAccelItem', StartForwardAccelSpeed: 'startForwardAccelSpeed',
};
for (const { itemId, matches } of possiblePetCatalogMatches) {
  for (const internalId of matches) {
    const archive = index.rho.find(row => row.name.toLowerCase() === ('flyingPet_' + internalId + '.rho').toLowerCase());
    assert.ok(archive);
    const bytes = await verifiedCache(archive.name);
    const reader = new RhoReader(new File([bytes], archive.name), archive);
    const record = reader.files.find(row => row.path.toLowerCase() === 'param@cn.bml');
    assert.ok(record);
    const parameter = parseBml(await reader.readRecord(record));
    const attributes = new Map(parameter.attributes.map(({ name, value }) => [name, value]));
    const stats = Object.fromEntries(Object.entries(petFields).map(([tag, field]) =>
      [field, Math.fround(Number(attributes.get(tag) ?? 0))]));
    assert.ok(Object.values(stats).every(Number.isFinite));
    const equipped = pick(applyFlyingPet(spec, item.engineGrade, {}, recording.speed, { body }, { stats },
      value => finalizeSpec(value, mode, recording.speed)));
    petRecords.push({ itemId, internalId, archive: archive.name, stats, equipped });
  }
}
atomicJson(output, { referenceHash: hash, equipment, item: { id: item.itemId, internalId: item.internalId,
  engineGrade: item.engineGrade }, bodyResource: { path: bodyResource.path, hash: bodyResource.hash,
  startForwardAccelFactorSpeed: bodyFields.StartForwardAccelFactorSpeed }, source, garage, speedTypes,
  throughPetPath, fittedThrust, impliedPetBonus: fittedThrust - throughPetPath.startForwardAccelSpeed,
  possiblePetCatalogMatches, petRecords });
console.log({ stock: garage.stock, configurations: Object.keys(garage).length,
  distinctThrust: [...new Set(Object.values(garage).map(row => row.startForwardAccelSpeed))],
  throughPetPath, fittedThrust, petRecords });
