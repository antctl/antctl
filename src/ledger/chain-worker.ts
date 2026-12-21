// A hashing worker for checking a long chain: it gets pages of rows and sends back their breaks.
import { parentPort } from 'node:worker_threads';
import { checkPage, type Page } from './chain-page.js';

parentPort?.on('message', (message: { n: number; page: Page }) => {
  parentPort?.postMessage({ n: message.n, problems: checkPage(message.page) });
});
