'use strict';
// prints this install's mailbox for one instance id as JSON (env selects the install)
const m = require('../../lib/messaging/mailbox');
console.log(JSON.stringify(m.listInbox(process.argv[2]).map(e => ({ body: e.body, from: e.from, fromLabel: e.fromLabel, origin: e.origin, seedType: e.seedType, read: e.read }))));
process.exit(0);
