'use strict';
// Stub TUI child: enables SGR mouse tracking, paints "ROW n" on every row of
// ITS OWN screen, logs each report it receives to $MOUSE_STUB_LOG, and
// highlights (inverse) the row it was told about. Used by the drag-copy harness.
const fs = require('fs');
const log = process.env.MOUSE_STUB_LOG;
const paint = () => {
  const rows = process.stdout.rows;
  let out = '\x1b[2J';
  for (let r = 1; r <= rows; r++) out += `\x1b[${r};1HROW ${r}`;
  process.stdout.write(out);
  if (log) fs.appendFileSync(log, `size ${process.stdout.columns}x${rows}\n`);
};
process.stdout.write('\x1b[?1049h\x1b[?1002h\x1b[?1006h');
paint();
process.stdout.on('resize', paint);
process.stdin.setRawMode(true);
process.stdin.on('data', d => {
  const s = d.toString('latin1');
  if (log) fs.appendFileSync(log, JSON.stringify(s) + '\n');
  const m = /\x1b\[<(\d+);(\d+);(\d+)([Mm])/.exec(s);
  if (m && m[4] === 'M') {
    const r = +m[3];
    process.stdout.write(`\x1b[${r};1H\x1b[7mROW ${r} HIT\x1b[0m`);
  }
  if (s === 'c') process.stdout.write('\x1b]52;c;' + Buffer.from('from child').toString('base64') + '\x07');
  if (s === 'Q') process.stdout.write('\x1b]52;c;?\x07');
  if (s === 'q') process.exit(0);
});
