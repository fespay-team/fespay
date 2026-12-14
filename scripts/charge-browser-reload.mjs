import { setTimeout as delay } from 'node:timers/promises';

export async function waitForReload(checkDocument, isConnected, timeout = 10000) {
  const start = performance.now();
  while (performance.now() - start < timeout) {
    if (!isConnected()) throw new Error('Chrome target disconnected during reload');
    try {
      if (await checkDocument()) return;
    } catch (error) {
      if (!isConnected() || error.code !== -32000 || error.message !== 'Inspected target navigated or closed') throw error;
    }
    await delay(80);
  }
  throw new Error('Timeout waiting for the new document after reload');
}
