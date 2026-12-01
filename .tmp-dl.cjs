const fs = require('node:fs');
const show = (f, a, b) => {
  const L = fs.readFileSync(f, 'utf8').split('\n');
  console.log('=== ' + f + ' ' + a + '~' + b + ' ===');
  for (let i = a - 1; i < Math.min(b, L.length); i++) console.log((i + 1) + '| ' + L[i]);
};
show('src/app/cuko-runner.ts', 520, 575);
