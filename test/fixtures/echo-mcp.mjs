// A fixture tool server (P08 point 0.17): the smallest MCP server over stdio, one JSON-RPC message
// per line, with one tool, `echo`, that answers its `text` and the value of a declared limit the
// harness passed in (`--limit <value>`, or the `ECHO_LIMIT` variable). It stands in for a real
// ability's server in the adapter tests and the real-tool turn.
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
const at = args.indexOf('--limit');
const limit = at >= 0 ? (args[at + 1] ?? '') : (process.env.ECHO_LIMIT ?? '');

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const answer = (id, result) => send({ jsonrpc: '2.0', id, result });

const lines = createInterface({ input: process.stdin });
lines.on('line', (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (message.id === undefined) return; // a notification, e.g. notifications/initialized
  switch (message.method) {
    case 'initialize':
      answer(message.id, {
        protocolVersion: message.params?.protocolVersion ?? '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'echo-mcp', version: '1.0.0' },
      });
      break;
    case 'ping':
      answer(message.id, {});
      break;
    case 'tools/list':
      answer(message.id, {
        tools: [
          {
            name: 'echo',
            description: 'Answers the text it is given, with the limit it was started with.',
            inputSchema: {
              type: 'object',
              properties: { text: { type: 'string', description: 'what to echo' } },
              required: ['text'],
            },
          },
        ],
      });
      break;
    case 'tools/call': {
      const text = String(message.params?.arguments?.text ?? '');
      answer(message.id, { content: [{ type: 'text', text: `echo: ${text} (limit=${limit})` }] });
      break;
    }
    default:
      send({
        jsonrpc: '2.0',
        id: message.id,
        error: { code: -32601, message: `no method ${message.method}` },
      });
  }
});
lines.on('close', () => process.exit(0));
