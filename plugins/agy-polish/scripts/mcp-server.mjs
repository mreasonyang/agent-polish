import { readFileSync, unwatchFile, watchFile } from 'node:fs';
import { basename, dirname } from 'node:path';
import { createInterface } from 'node:readline';
import { Worker } from 'node:worker_threads';
import { withLock } from './directory-lock.mjs';

const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const manifestFile = new URL('../plugin.json', import.meta.url);
const runtimeFile = new URL('./mcp-runtime.mjs', import.meta.url);
const plugins = dirname(dirname(import.meta.dirname));
const profile = dirname(plugins);
const installed = basename(plugins) === 'plugins' &&
  (basename(profile) === '.agents' ||
    (basename(profile) === 'config' && basename(dirname(profile)) === '.gemini'));

// Use the installer's lock when loading from a native plugin directory.
function readInstalled(action, signal) {
  return installed ? withLock(profile, action, signal) : action();
}

const active = new Map();
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
let stopping = false;
let initialized = false;
let desktop = false;

function write(frame) {
  if (!stopping) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
}

function fail(id, code, message) {
  write({ id, error: { code, message } });
}

async function initialize(id, params) {
  try {
    const { name, version } = await readInstalled(() => JSON.parse(readFileSync(manifestFile, 'utf8')));
    // Antigravity App advertises MCP Apps support; the CLI and ACP do not.
    desktop = Object.hasOwn(params?.capabilities?.extensions ?? {}, 'io.modelcontextprotocol/ui');
    write({ id, result: {
      protocolVersion: versions.includes(params?.protocolVersion) ? params.protocolVersion : versions[0],
      capabilities: { tools: { listChanged: true } },
      serverInfo: { name, version }
    } });
  } catch {
    fail(id, -32603, 'Could not read the agy-polish installation.');
  }
}

async function call(id, method, params) {
  const controller = new AbortController();
  const { signal } = controller;
  active.set(id, controller);
  const reply = Promise.withResolvers();
  try {
    // A fresh worker reads the current module graph without disconnecting MCP.
    await readInstalled(() => new Promise(loaded => {
      signal.throwIfAborted();
      const worker = new Worker(runtimeFile, {
        workerData: { method, params, args: process.argv.slice(2), desktop }, stdout: true, stderr: true
      });
      worker.stdout.resume();
      worker.stderr.resume();
      const cancel = () => worker.postMessage('cancel');
      signal.addEventListener('abort', cancel, { once: true });
      worker.on('message', message => {
        if (message.ready) loaded();
        else reply.resolve(message);
      });
      const finish = () => {
        loaded();
        reply.resolve();
        signal.removeEventListener('abort', cancel);
      };
      worker.once('error', finish);
      worker.once('exit', finish);
    }), signal);
    const response = await reply.promise;
    if (signal.aborted) return;
    if (!response) throw new Error('AgY Polish runtime did not reply');
    write({ id, ...response });
  } catch {
    if (!signal.aborted) fail(id, -32603, 'Could not load the installed agy-polish runtime.');
  } finally {
    active.delete(id);
  }
}

lines.on('line', (line) => {
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    fail(null, -32700, 'Parse error');
    return;
  }
  if (request?.jsonrpc !== '2.0' || typeof request.method !== 'string') {
    fail(null, -32600, 'Invalid request');
    return;
  }
  const { id, method, params } = request;
  if (id === undefined) {
    if (method === 'notifications/cancelled') active.get(params?.requestId)?.abort();
    if (method === 'notifications/initialized') initialized = true;
    return;
  }
  if ((typeof id !== 'string' && typeof id !== 'number') || active.has(id)) {
    fail(null, -32600, 'Invalid request id');
    return;
  }
  switch (method) {
    case 'initialize':
      void initialize(id, params);
      break;
    case 'ping':
      write({ id, result: {} });
      break;
    case 'tools/list':
    case 'tools/call':
      void call(id, method, params);
      break;
    default:
      fail(id, -32601, 'Method not found');
  }
});

watchFile(manifestFile, { interval: 500, persistent: false }, (current, previous) => {
  if (initialized && current.nlink && (current.ino !== previous.ino ||
    current.ctimeMs !== previous.ctimeMs || current.mtimeMs !== previous.mtimeMs || current.size !== previous.size)) {
    write({ method: 'notifications/tools/list_changed' });
  }
});

function stop() {
  if (stopping) return;
  stopping = true;
  unwatchFile(manifestFile);
  for (const controller of active.values()) controller.abort();
  lines.close();
  process.stdin.destroy();
}

lines.on('close', stop);
process.stdin.on('error', stop);
process.stdout.on('error', stop);
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, stop);
