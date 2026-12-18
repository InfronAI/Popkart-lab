// Pin compatibility only for exact bundles verified against saved trajectories.
const originalEx = '835cd4c2199f7711bc666588b066fb1c6c8e049c3dc0c71f2d114108487d3ad5';
export const exceedSourceHash = hash => hash === '979ff47ee935e8cfe669482e52d0998828b7de80ede0bd6df13643839bc74e66' ? originalEx : hash;
export const legacySourceHash = hash => exceedSourceHash(hash) === originalEx
  ? 'd0a146cb6617567690f99d190eca2b5b97eb26230007e617a22e2f29bafa12a7' : hash;

// Normalized version of the archived engine, verified with deterministic replay.
export const compatibleRuntimeHash = hash => hash === '83290d3dcb1a658bf0df958cec8ee9a43a1cfc848ab338cbadd613e18eea861a'
  ? '979ff47ee935e8cfe669482e52d0998828b7de80ede0bd6df13643839bc74e66' : hash;
