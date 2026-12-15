#!/usr/bin/env node
// 테스트용 void 프로세스: argv = <root> <name> <mode>. mode=cli → `void browser view` 와 같은 경로, mode=open → 열고 READY 출력 후 대기.
const [root, name, mode] = process.argv.slice(2);
const repo = require('path').join(__dirname, '..', '..');
const vb = require(repo + '/lib/voidBrowser'), store = require(repo + '/lib/voidBrowserStore'), view = require(repo + '/lib/voidBrowserView');
store.unlock(root, 'correct horse battery');
(async () => {
  if (mode === 'cli') { await view.cli(name, [], { askYesNo: async () => true }); return; }
  const v = await view.open(name, { root });
  console.log('READY ' + v.info.url);
  await v.done;
})().catch((e) => { console.error('ERR ' + e.message); process.exit(1); });
