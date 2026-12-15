'use strict';
// Runs runXtermWrapped around a child command (argv[2..]) inside whatever tty it is given.
const { runXtermWrapped } = require('../lib/xtermFrame');
const [cmd, ...args] = process.argv.slice(2);
runXtermWrapped({ command: cmd, args }, { ...process.env }, process.env.LABEL || 'harness', { liveBars: false, vpad: process.env.VPAD ? +process.env.VPAD : undefined, forceWrapperMouse: process.env.FORCE_WM === '1' })
  .then(r => process.exit(r ? 0 : 3));
