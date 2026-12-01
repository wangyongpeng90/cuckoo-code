const fs = require('node:fs');
const path = require('node:path');
const ROOT = 'C:\\d\\SourceCode\\2026\\deepseek-harness2';

if (!fs.existsSync(ROOT)) { console.log('目录不存在: ' + ROOT); process.exit(0); }

console.log('=== 顶层 ===');
for (const e of fs.readdirSync(ROOT, { withFileTypes: true })) {
  console.log((e.isDirectory() ? '[D] ' : '    ') + e.name);
}

const SKIP = new Set(['node_modules', '.git', 'dist', 'out', 'build', '.next', 'coverage']);
const hits = [];
const walk = (dir) => {
  let items = [];
  try { items = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
  for (const m of items) {
    if (SKIP.has(m.name)) continue;
    const p = path.join(dir, m.name);
    if (m.isDirectory()) { walk(p); continue; }
    if (!/\.(ts|tsx|js|mjs|cjs|md)$/.test(m.name)) continue;
    if (m.name.length > 120) continue;
    let s = '';
    try { s = fs.readFileSync(p, 'utf8'); } catch (e) { continue; }
    if (!/compact|compress|summariz|摘要|压缩/i.test(s)) continue;
    const lines = s.split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (/compact|compress|summariz|摘要|压缩/i.test(lines[i]) && hits.length < 80) {
        hits.push(path.relative(ROOT, p) + ':' + (i + 1) + ': ' + lines[i].trim().slice(0, 160));
      }
    }
  }
};
walk(ROOT);
console.log('');
console.log('=== 关键词命中 ' + hits.length + ' 条（最多 80） ===');
console.log(hits.join('\n'));
