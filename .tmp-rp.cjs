const fs = require('node:fs');
const path = require('node:path');
const ROOT = 'C:\\d\\SourceCode\\2026\\deepseek-harness2';
const show = (rel, max) => {
  const p = path.join(ROOT, rel);
  if (!fs.existsSync(p)) { console.log('=== ' + rel + ' 不存在 ==='); return; }
  const L = fs.readFileSync(p, 'utf8').split('\n');
  console.log('=== ' + rel + ' (' + L.length + ' 行) ===');
  for (let i = 0; i < Math.min(max || L.length, L.length); i++) console.log((i + 1) + '| ' + L[i]);
  if (L.length > (max || L.length)) console.log('...还有 ' + (L.length - max) + ' 行');
};
show('packages/compaction/compaction-basic/src/config.ts', 120);
show('packages/compaction/compaction-basic/src/index.ts', 220);
show('packages/compaction/README.md', 80);
