// The launcher's entry (`dist/launcher.js`, ADR-0020): the serving process runs it with the same
// Node, for each run, as `launcher.js <pipe> <handle>`.
import { runLauncher } from './launcher/launcher.js';

runLauncher(process.argv.slice(2));
