'use strict';
// prints this install's mailbox for one instance id as JSON (env selects the install)
const m = require('../../lib/messaging/mailbox');
// ASCII-only output (\uXXXX escapes) so a console code page (cp949) cannot mangle what the test reads back
console.log(JSON.stringify(m.listInbox(process.argv[2]).map(e => ({ body: e.body, from: e.from, fromLabel: e.fromLabel, origin: e.origin, seedType: e.seedType, read: e.read }))).replace(/[\u007f-\uffff]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')));
process.exit(0);
