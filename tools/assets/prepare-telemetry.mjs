import '../../apps/training-lab/src/bootstrap.mjs';
import { VEHICLES } from '../../apps/training-lab/src/config.mjs';
import { airModule } from '../../apps/training-lab/src/air-module.mjs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, createReadStream } from 'node:fs';
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Readable } from 'node:stream';
import { createRequire } from 'node:module';

const root = fileURLToPath(new URL('../../', import.meta.url)),
  repo = path.join(root, 'KartSim');
const out = path.join(root, 'apps/training-lab/public/race-assets'),
  cache = path.join(root, '.scene-cache');
const requireLab = createRequire(path.join(root, 'apps/training-lab/package.json'));
const { RhoReader } = await import('../../KartSim/client/src/codecs/rho.ts');
const { parseResourceManifest } = await import('../../KartSim/client/src/resources/manifest.ts');
const { decodeArchiveIndex } = await import('../../KartSim/client/src/resources/archive-index.ts');
const { readTrackSettings } = await import('../../KartSim/client/src/resources/track-model-admission.ts');
const { kv: applyTrackFog } = await import('../../KartSim/client/src/generated/world.js');
const { Sw: ResourceLibrary } = await import('../../KartSim/client/src/generated/library.js');
const { y9, s2: readBml, hB: inspectScene, sn: resolveTexture } = await import('../../KartSim/client/src/generated/formats.js');
await Promise.all([mkdir(cache, { recursive: true }), mkdir(out, { recursive: true })]);
const hash = (b) => createHash('sha256').update(b).digest('hex');
const metadata = path.join(repo, 'mirror/__p3553');
const manifest = parseResourceManifest(
  JSON.parse(await readFile(path.join(metadata, 'resources'))),
  'p3553',
);
const index = await decodeArchiveIndex(
  Readable.toWeb(createReadStream(path.join(metadata, 'archive-index'))),
  manifest,
);
const revision = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
async function verifiedBytes(name, file, download = false) {
  const gitPath = 'mirror/p3553/' + name;
  const pointer = execFileSync('git', ['-C', repo, 'show', revision + ':' + gitPath], {
    encoding: 'utf8',
  });
  const expected = pointer.match(/oid sha256:([a-f0-9]{64})/)[1];
  if (download && !existsSync(file)) {
    const tmp = file + '.' + process.pid + '.part';
    execFileSync('curl', [
      '-fsSL',
      '--retry',
      '2',
      '--max-time',
      '120',
      '-o',
      tmp,
      'https://media.githubusercontent.com/media/kbl13350/KartSim/' + revision + '/' + gitPath,
    ]);
    if (hash(await readFile(tmp)) !== expected) throw Error('Download verification failed ' + name);
    await rename(tmp, file);
  }
  const bytes = await readFile(file);
  if (hash(bytes) !== expected) throw Error('Resource verification failed ' + name);
  return bytes;
}
async function archive(name, file, download = false) {
  const bytes = await verifiedBytes(name, file, download);
  return new RhoReader(
    new File([bytes], name),
    index.rho.find((i) => i.name === name),
  );
}
const tempTextures = path.join(cache, 'textures');
await mkdir(tempTextures, { recursive: true });
const venv = path.join(cache, 'image-tools'),
  py = path.join(venv, 'bin/python');
if (!existsSync(py)) execFileSync('python3', ['-m', 'venv', venv]);
try {
  execFileSync(py, ['-c', 'import PIL'], { stdio: 'ignore' });
} catch {
  execFileSync(py, ['-m', 'pip', 'install', 'Pillow>=10,<14'], { stdio: 'inherit' });
}
// Keep the frame UVs, icon inset and speed-slot capacity from the same client as the physics.
const { bundledVehicleSpecCatalog } = await import('../../KartSim/client/src/physics/bundled.ts');
const items = await archive('item.rho', path.join(cache, 'item.rho'), true);
async function slotFile(name) {
  const file = items.files.find(f => f.path.toLowerCase() === 'slot/' + name.toLowerCase());
  if (!file) throw Error('Race slot resource missing ' + name);
  return items.readRecord(file);
}
const template = readBml(await slotFile('slot_template.bml'));
const frameCatalog = readBml(await slotFile('slot_frameResource.bml'));
const attr = (node, name) => node?.attributes?.find(a => a.name === name)?.value;
const normalFrame = attr(frameCatalog.children.find(n => attr(n, 'name') === 'normal'), 'texture');
const slotFrames = ['2','1'].map(type => {
  const node = template.children.find(n => n.name === 'Slot' && attr(n, 'type') === type);
  const [x,y,right,bottom] = attr(node, 'uvRc').split(/\s+/).map(Number);
  return { crop: [x,y,right-x,bottom-y], inset: Number(attr(node, 'adjustValue')) };
});
const slotImages = {};
for (const name of [normalFrame, 'item6', 'item14']) {
  const bytes = await slotFile(name + '.png'), file = hash(bytes) + '.png';
  if (!existsSync(path.join(out, file))) await writeFile(path.join(out, file), bytes);
  slotImages[name] = file;
}
const capacities = Object.fromEntries(VEHICLES.map(({ id }) => [id, bundledVehicleSpecCatalog().lookup(id, 7).spec.speedSlotCapacity]));
await writeFile(path.join(out, 'nitro-hud.json.tmp'), JSON.stringify({ frames:slotFrames, capacities,
  images: { frame:slotImages[normalFrame], 6:slotImages.item6, 14:slotImages.item14 } }));
await rename(path.join(out, 'nitro-hud.json.tmp'), path.join(out, 'nitro-hud.json'));
// Store the original audio packets once. The browser decodes only the chosen
// theme song and the engine samples belonging to the current car.
async function audioFile(reader, entry) {
  const bytes = await reader.readRecord(entry);
  const name = hash(bytes) + '.ogg';
  if (!existsSync(path.join(out, name))) await writeFile(path.join(out, name), bytes);
  return name;
}
const audio = { themes: {}, vehicles: {} };
for (const theme of ['village', 'forest', 'ice', 'desert', 'beach', 'factory']) {
  const songs = [];
  for (const variant of [theme, theme + '2']) {
    const name = 'sound_bgm_' + variant + '.rho';
    if (!index.rho.some(record => record.name === name)) continue;
    const reader = await archive(name, path.join(cache, name), true);
    for (const file of reader.files.filter(f => /\.ogg$/i.test(f.path)))
      songs.push(await audioFile(reader, file));
  }
  if (!songs.length) throw Error('Track background music missing ' + theme);
  audio.themes[theme] = songs;
}
const kartSound = 'sound_fx_kart.rho';
const fx = await archive(kartSound, path.join(cache, kartSound), true);
const fxFiles = new Map(fx.files.map(f => [f.path.toLowerCase(), f]));
for (const name of ['drift', 'crash', 'shock']) {
  const file = fxFiles.get(name + '.ogg');
  if (!file) throw Error('Car sound effects missing ' + name + '.ogg');
  audio[name] = await audioFile(fx, file);
}
async function vehicleAudio(id, grade, engine = 'common') {
  const clips = {};
  for (const key of ['motor', 'booster', 'boosterDrift', 'boosterStart', 'boosterZone', 'boosterJumpZone',
    'boosterDelivery', 'boosterPlay', 'exceed', ...(grade > 6 ? ['dualBoosterReady', 'dualBooster', 'charger'] : [])]) {
    const suffix = '/' + key.toLowerCase() + '.ogg';
    const file = fxFiles.get('engine_' + engine.toLowerCase() + suffix) ?? fxFiles.get('engine_common' + suffix);
    if (file) clips[key] = await audioFile(fx, file);
  }
  if (!clips.motor) throw Error('Car model missing engine sound ' + id);
  audio.vehicles[id] = clips;
}
// Only 6 KB of this 360 MB container belongs to the default tire mark.
async function defaultSkidTexture() {
  const expected = 'cf32a7161a5f5a2dc03c161e182c03f03cc4ce82b2933cf2d8a9f35fccbac975';
  const local = path.join(cache, 'drift-default.png');
  if (existsSync(local)) {
    const bytes = await readFile(local);
    if (hash(bytes) === expected) return bytes;
  }
  const name = 'stuff.rho', entry = index.rho.find(a => a.name === name);
  const url = 'https://media.githubusercontent.com/media/kbl13350/KartSim/' + revision + '/mirror/p3553/' + name;
  const reader = new RhoReader({ name, size: entry.mediaSize, slice(start, end) {
    return { arrayBuffer: async () => Uint8Array.from(execFileSync('curl', [
      '-fsSL', '--retry', '2', '--max-time', '30', '--range', start + '-' + (end - 1), url,
    ], { maxBuffer: 16384 })).buffer };
  } }, entry);
  const bytes = await reader.readRecord(reader.files.find(f => f.path === 'skidMark/texture/default.png'));
  if (hash(bytes) !== expected) throw Error('Default tire trail resource validation failed');
  await writeFile(local, bytes);
  return bytes;
}
const { buildVehicles } = await import('./prepare-vehicle-assets.mjs');
const adConfig = await buildVehicles({
  index,
  out,
  vehicleAudio,
  python: py,
  readPart: (name) => verifiedBytes(name, path.join(cache, name), true),
  skidTexture: await defaultSkidTexture(),
  plateArchive: await archive('stuff2_plate.rho', path.join(cache, 'stuff2_plate.rho'), true),
  riderArchive: await archive('character_bazzi.rho', path.join(cache, 'character_bazzi.rho'), true),
  effects: await archive('effect.rho', path.join(cache, 'effect.rho'), true),
});
await writeFile(path.join(out, 'audio.json.tmp'), JSON.stringify(audio));
await rename(path.join(out, 'audio.json.tmp'), path.join(out, 'audio.json'));
const common = await archive('theme_common.rho', path.join(cache, 'theme_common.rho'), true);
const adArchive = await archive('zeta_cn_ppl.rho', path.join(cache, 'zeta_cn_ppl.rho'), true);
const adTable = adArchive.files.find(f => f.path.toLowerCase() === 'ppl.bml');
const inGame = readBml(await adArchive.readRecord(adTable)).children.find(n => attr(n, 'groupName') === 'ingame');
const campaign = attr(inGame?.children[0], 'folderName');
if (!campaign) throw Error('Missing track ad campaign directory');
const alternatives = adConfig.children.find(n => n.name === 'altTheme')?.children ?? [];
const ids = ['village_R01', 'forest_R02', 'ice_R01', 'desert_R01'];
for (const id of ids) {
  const name = 'track_' + id + '.rho',
    theme = 'theme_' + id.split('_')[0] + '.rho';
  const tr = await archive(name, path.join(repo, 'mirror/p3553', name)),
    th = await archive(theme, path.join(cache, theme), true);
  const themeId = id.split('_')[0];
  const alternate = alternatives.find(n => attr(n, 'orgTheme') === themeId ||
    (attr(n, 'mirror') === 'true' && attr(n, 'altTheme') === themeId));
  const fallback = alternate && (attr(alternate, 'orgTheme') === themeId
    ? attr(alternate, 'altTheme') : attr(alternate, 'orgTheme'));
  // Give the client's texture resolver the actual folders and file names. A flat stem
  // index loses case and format priority (village has different cement04.dds and .png).
  const sources = [[tr, 'track_/' + id], [th, 'theme_/' + themeId], [common, 'theme_/common'], [adArchive, 'ppl']];
  const library = new ResourceLibrary({
    files: sources.flatMap(([reader, mount]) => reader.files.map(record => ({
      virtualPath: mount + '/' + record.path, containerId: mount, sourceName: reader.source.name,
      absenceAuthoritative: true, bytes: () => reader.readRecord(record),
    }))),
    region: 'cn', archives: [], errors: [], warnings: [], archiveIndexes: index,
    manifestAvailable: true, manifestMountPaths: new Set(sources.map(([, mount]) => mount)),
  });
  const adSources = [themeId, fallback].filter(Boolean).map(theme => ({
    id: 'advertisement:' + theme, canonicalPrefix: 'ppl/ingame/' + campaign + '/' + theme, mountPath: 'ppl',
  })).filter(source => library.entriesUnderCanonicalPrefix(source.canonicalPrefix).length);
  const stored = new Map(), missing = new Set();
  async function mapTexture(texture, modelPath) {
    const key = texture.name;
    if (stored.has(key)) return stored.get(key);
    const hit = resolveTexture(library, modelPath, { id }, texture, adSources);
    if (hit.status === 'unresolved') throw Error(hit.reason);
    if (hit.status !== 'found') {
      missing.add(key);
      return null;
    }
    const bytes = await hit.entry.bytes(), stem = hash(bytes);
    const filename = stem + '.png';
    if (!existsSync(path.join(out, filename)))
      await writeFile(path.join(tempTextures, stem + '.' + hit.extension), bytes);
    stored.set(key, filename);
    return filename;
  }
  const models = {};
  let settings;
  for (const file of ['track.1s', 'skydome.1s']) {
    const entry = tr.files.find(f => f.path === file);
    if (!entry) continue;
    const raw = await tr.readRecord(entry);
    const { root } = y9(raw);
    const model = hash(raw) + '.1s';
    if (!existsSync(path.join(out, model))) await writeFile(path.join(out, model), raw);
    if (root.kind === 'track') {
      const track = readTrackSettings(root), scene = {};
      applyTrackFog(scene, track);
      const fog = scene.fog;
      settings = { cameraFar: track.cameraFar,
        fog: fog && { color: fog.color.toArray(), near: fog.near, far: fog.far, density: fog.density } };
    }
    const images = {};
    for (const candidate of inspectScene(root.kind === 'track' ? root.scene : root).candidates) {
      const sampler = candidate.state.texture.value;
      if (sampler?.name && !(sampler.name in images)) images[sampler.name] = await mapTexture(sampler, 'track_/' + id + '/' + file);
    }
    models[file === 'track.1s' ? 'course' : 'sky'] = { model, images };
  }
  const target = path.join(out, id + '.json');
  execFileSync(py, [
    '-c',
    `from pathlib import Path
from PIL import Image
import sys
a,b=map(Path,sys.argv[1:])
for f in a.iterdir():
    target=b/(f.stem+'.png')
    if not target.exists():
        with Image.open(f) as image: image.convert('RGBA').save(target)
`,
    tempTextures,
    out,
  ]);
  await writeFile(target + '.tmp', JSON.stringify({ id, settings, models, missing: [...missing] }));
  await rename(target + '.tmp', target);
  console.log(id, Object.keys(models).length, 'Assemble client scene', stored.size, 'Texture', missing.size, 'Unmatched names');
}
await requireLab('esbuild').build({
  entryPoints: { view: path.join(root, 'apps/training-lab/src/rendering/race-renderer.mjs'),
    sound: path.join(root, 'apps/training-lab/src/rendering/race-audio.mjs') },
  bundle: true,
  plugins: [{ name: 'kart-air', setup(build) {
    build.onLoad({ filter: /[/\\]generated[/\\]vehicle\.js$/ }, file => file.suffix === '?race-air'
      ? { contents: airModule(pathToFileURL(file.path)), resolveDir: path.dirname(file.path) } : undefined);
  } }],
  format: 'esm',
  minify: true,
  nodePaths: [path.join(repo, 'client/node_modules')],
  outdir: out,
});
