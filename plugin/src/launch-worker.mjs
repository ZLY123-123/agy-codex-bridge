import { parentPort, workerData } from 'node:worker_threads';
import { resolveCommand } from './config.mjs';

// Keep Windows PATH, Appx and CLI version probes off the daemon's HTTP loop.
// Reusing this worker also preserves the version cache between model queries.
parentPort.on('message', refresh => {
  try {
    const launch = resolveCommand(workerData.command, workerData.args, process.env, refresh);
    parentPort.postMessage({ launch });
  } catch (error) {
    parentPort.postMessage({ error });
  }
});
