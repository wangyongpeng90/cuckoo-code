const fs = require('node:fs');
const show = (f) => {
  const L = fs.readFileSync(f, 'utf8').split('\n');
  console.log('=== ' + f + ' (' + L.length + ' 行) ===');
  for (let i = 0; i < L.length; i++) console.log((i + 1) + '| ' + L[i]);
};
show('src/session/compaction.ts');
show('src/ui/cuko/compress-history.ts');
