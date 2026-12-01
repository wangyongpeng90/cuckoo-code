const fs = require('node:fs');
const path = require('node:path');
const ROOT = 'node_modules/@assistant-ui/react-markdown';
const hits = [];
const walk = (p) => {
  let items = [];
  try { items = fs.readdirSync(p, { withFileTypes: true }); } catch (e) { return; }
  for (const m of items) {
    const q = path.join(p, m.name);
    if (m.isDirectory()) { walk(q); continue; }
    if (!/\.(js|mjs|cjs|d\.ts)$/.test(m.name)) continue;
    const s = fs.readFileSync(q, 'utf8');
    if (s.indexOf('defer') < 0) continue;
    const lines = s.split('\n');
    lines.forEach((l, i) => {
      if (l.indexOf('defer') >= 0 && l.length < 400) hits.push(q + ':' + (i + 1) + ': ' + l.trim());
    });
  }
};
walk(ROOT);
console.log('命中 ' + hits.length + ' 行，前 25 条：');
console.log(hits.slice(0, 25).join('\n'));
