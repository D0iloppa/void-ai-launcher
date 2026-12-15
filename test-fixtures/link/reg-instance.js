'use strict';
// reg-instance.js <id> <pid> [tool] [session] [cwd] — publish a fake live void instance in this install's registry
const fs = require('fs'), path = require('path');
const reg = require('../../lib/messaging/registry');
const [id, pid, tool = '', session = '', cwd = ''] = process.argv.slice(2);
fs.writeFileSync(path.join(reg.REGISTRY_DIR, id + '.json'), JSON.stringify({ id, label: id.split('-')[0], pid: Number(pid), cwd, tool, session }));
console.log('registered ' + id);
