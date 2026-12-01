const fs = require('node:fs');
const { execSync } = require('node:child_process');
let list = '';
try { list = execSync('git grep -l "MarkdownTextPrimitive" -- src').toString(); } catch (e) { list = ''; }
const files = list.trim().split('\n').filter(Boolean);
console.log('命中文件: ' + (files.length ? files.join(' , ') : '(没有)'));
for (const f of files) {
  console.log('');
  console.log('=== ' + f + ' ===');
  console.log(fs.readFileSync(f, 'utf8'));
}
if (!files.length) {
  const alt = execSync('git grep -ln "MarkdownText" -- src/components').toString();
  console.log('备用命中: ' + alt.trim());
}
