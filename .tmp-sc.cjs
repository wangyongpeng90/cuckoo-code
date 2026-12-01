const fs = require('node:fs');
const show = (f, a, b) => {
  const L = fs.readFileSync(f, 'utf8').split('\n');
  console.log('=== ' + f + ' ' + a + '~' + Math.min(b, L.length) + ' ===');
  for (let i = a - 1; i < Math.min(b, L.length); i++) console.log((i + 1) + '| ' + L[i]);
};
show('src/components/assistant-ui/elements/follow-up-suggestions.aui.tsx', 1, 70);
show('src/components/assistant-ui/elements/thread.aui.tsx', 1, 120);
