// @ts-check
// JSON-RPC 2.0 over stdio, as the Model Context Protocol's stdio transport uses it: one JSON message
// per line on stdin, one per line on stdout. Knows nothing about tools; see server.js.
// stdout carries only protocol messages, so everything else must go to stderr.

/** Protocol revisions this server speaks, newest first. */
const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

const ERR = { PARSE: -32700, INVALID_REQUEST: -32600, METHOD_NOT_FOUND: -32601, INVALID_PARAMS: -32602, INTERNAL: -32603 };

/** An error the client should see as is (its message must hold nothing private). */
class RpcError extends Error {
  /** @param {number} code @param {string} message */
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/** The client's revision when this server speaks it, else the newest one. */
const negotiateVersion = (requested) => (PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[0]);

/**
 * @typedef {Record<string, (params: any) => any>} Handlers  method name → result (or a promise of one)
 */

/**
 * Handle one parsed message. Returns the response, or null for a notification (or a stray
 * response from the client), which gets none.
 * @param {Handlers} handlers
 * @param {any} msg
 * @param {(line: string) => void} [log]
 */
async function dispatch(handlers, msg, log = () => {}) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg) || msg.jsonrpc !== '2.0') return errorResponse(null, ERR.INVALID_REQUEST, 'Invalid request');
  if (typeof msg.method !== 'string') return null; // a response to something we never send
  const notification = !('id' in msg);
  const id = msg.id;
  if (!notification && !(typeof id === 'string' || typeof id === 'number')) return errorResponse(null, ERR.INVALID_REQUEST, 'Invalid request id');
  const handler = Object.prototype.hasOwnProperty.call(handlers, msg.method) ? handlers[msg.method] : undefined;
  if (!handler) return notification ? null : errorResponse(id, ERR.METHOD_NOT_FOUND, `Unknown method: ${msg.method}`);
  try {
    const result = await handler(msg.params && typeof msg.params === 'object' ? msg.params : {});
    return notification ? null : { jsonrpc: '2.0', id, result: result ?? {} };
  } catch (e) {
    if (e instanceof RpcError) return notification ? null : errorResponse(id, e.code, e.message);
    log(`[error] ${msg.method}: ${e && e.stack ? e.stack : e}`);
    return notification ? null : errorResponse(id, ERR.INTERNAL, 'Internal error');
  }
}

const errorResponse = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

/**
 * Serve handlers on a pair of streams until the input ends. Messages are handled one at a time,
 * in order, so replies keep their order too.
 * @param {Handlers} handlers
 * @param {{input?: NodeJS.ReadableStream, output?: NodeJS.WritableStream, log?: (line: string) => void, maxLineBytes?: number}} [io]
 * @returns {Promise<void>} resolves when the input is closed
 */
function serveStdio(handlers, { input = process.stdin, output = process.stdout, log = (l) => process.stderr.write(`${l}\n`), maxLineBytes = 4 * 1024 * 1024 } = {}) {
  let buffer = '';
  let queue = Promise.resolve();
  const send = (response) => response && output.write(`${JSON.stringify(response)}\n`);
  const handleLine = async (line) => {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return send(errorResponse(null, ERR.PARSE, 'Parse error'));
    }
    send(await dispatch(handlers, msg, log));
  };
  return new Promise((resolve) => {
    input.setEncoding?.('utf8');
    input.on('data', (chunk) => {
      buffer += chunk;
      let nl;
      while ((nl = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        queue = queue.then(() => handleLine(line));
      }
      if (buffer.length > maxLineBytes) {
        buffer = '';
        queue = queue.then(() => send(errorResponse(null, ERR.INVALID_REQUEST, 'Message too large')));
      }
    });
    input.on('end', () => {
      const rest = buffer;
      buffer = '';
      queue.then(() => handleLine(rest)).then(() => resolve());
    });
  });
}

module.exports = { PROTOCOL_VERSIONS, ERR, RpcError, negotiateVersion, dispatch, serveStdio };
