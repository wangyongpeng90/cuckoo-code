const fs = require('node:fs');
const show = (f, a, b) => {
  const L = fs.readFileSync(f, 'utf8').split('\n');
  console.log('=== ' + f + ' ' + (a || 1) + '~' + (b || L.length) + ' ===');
  for (let i = (a || 1) - 1; i < Math.min(b || L.length, L.length); i++) console.log((i + 1) + '| ' + L[i]);
};
show('src/components/assistant-ui/elements/virtualized-messages.aui.tsx');
show('src/components/assistant-ui/elements/thread.aui.tsx', 240, 320);
show('src/ui/cuko/app.tsx', 1855, 1890);
