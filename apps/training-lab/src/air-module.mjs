// Expose the release's private airflow presentation without importing the kart
// catalog, physics tables and UI into the monitor. Both module loaders use this
// projection of the same pinned sources; the original client stays intact.
import { readFileSync } from 'node:fs';

function section(source, start, end) {
  const a = source.indexOf(start);
  const b = source.indexOf(end, a + start.length);
  if (a < 0 || b < 0) throw Error('Current KartSim version missing graphics module fragment ' + start);
  return source.slice(a, b);
}

export function airModule(url) {
  const vehicle = readFileSync(url, 'utf8');
  const world = readFileSync(new URL('./world.js', url), 'utf8');
  const library = readFileSync(new URL('./library.js', url), 'utf8');
  return [
    "import { Ao, ca, ie, p2, c3, L6 } from './formats.js';",
    "import { D1, a5, B2, nn, IN, D2, T2, Vt, h3, F1, H, J9, M1, R9, S1, _0, _9, d3, e9, h9, l1, r1, s1, s5, t9, u1, u9, v1, v9, y1 } from './vendor.js';",
    "import { createDriftEffectClass } from '../vehicle/drift-effect.ts';",
    "import { ModelBinaryCursor } from '../resources/model-binary-cursor.ts';",
    "import { ModelObjectReader } from '../resources/model-object-reader.ts';",
    "import { createModelRecordDecoders, isModelElement } from '../resources/model-record-decoders.ts';",
    'const Y20 = 100000;',
    section(library, 'function xa(n)', 'class s7 extends ModelObjectReader'),
    "import { CharacterMotionSequencer } from '../vehicle/motion-sequencer.ts';",
    "import { StandardMotionController } from '../vehicle/animation-selectors.ts';",
    section(vehicle, 'const Ji = Math.fround(0.3)', 'class b10 extends'),
    section(vehicle, 'function M10(n)', 'function x10(n)'),
    section(vehicle, 'function ak(n, e, t)', 'function S10(n)'),
    section(vehicle, 'function m1(n, e)', 'const C10 ='),
    section(vehicle, 'function D8(n, e)', 'const ES ='),
    'export { FI as readRiderClip, ag as RiderController };',
    section(library, 'class s7 extends ModelObjectReader', 'const Hx ='),
    section(library, 'const n6 = [', 'const I90 ='),
    'export { xa as readKartModel, J20 as readKartSequence, vh as KartBodyAnimation };',
    "import { createMotionBlurEffectClass } from '../vehicle/motion-blur-effect.ts';",
    section(vehicle, 'const motionBlurRendererOps =', 'const trackSurroundAudioOps'),
    'export const KartBlur = createMotionBlurEffectClass(motionBlurRendererOps);',
    section(vehicle, 'const driftEffectDependencies = {', 'function Ze0('),
    'export const KartDriftEffect = createDriftEffectClass(driftEffectDependencies);',
    "import { createTailLampEffectClass } from '../vehicle/tail-lamp-effect.ts';",
    section(vehicle, 'const Ea = createTailLampEffectClass(', 'const H8 ='),
    'export { Ea as KartTailLamps };',
    section(world, 'class rP {', 'class sP {'),
    section(vehicle, 'function ve0(n)', 'function vk(n)'),
    'export { ye0 as prepareChargerTextures, ve0 as configureChargerMaterials };',
    section(vehicle, 'const H8 = "effect/zetAir/zetAir.png"', 'const Fk ='),
    section(vehicle, 'const dC = E2(', 'const g7 ='),
    'export { fr as KartShadow, lv as KartAirEffect, M50 as loadKartAirTexture, rP as ClientRandom };',
  ].join('\n');
}
