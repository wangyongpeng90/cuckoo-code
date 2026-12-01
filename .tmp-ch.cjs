const fs = require('node:fs');
const f = 'src/ui/cuko/compress-history.ts';
const L = fs.readFileSync(f, 'utf8').split('\n');
console.log('=== ' + f + ' (' + L.length + ' 行) ===');
for (let i = 0; i < Math.min(200, L.length); i++) console.log((i + 1) + '| ' + L[i]);
if (L.length > 200) console.log('...还有 ' + (L.length - 200) + ' 行');
