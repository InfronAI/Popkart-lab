export const time = ms => Math.floor(ms / 60000) + ':' + String(Math.floor(ms / 1000) % 60).padStart(2, '0') +
  '.' + String(Math.floor(ms / 10) % 100).padStart(2, '0');
