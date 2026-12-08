import { readFileSync, unwatchFile, watchFile } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { Worker } from 'node:worker_threads';
import { withLock } from './directory-lock.mjs';
import { installationEnabled, nativeInstallation, settingsPath } from './native-installation.mjs';

const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const installation = nativeInstallation(dirname(import.meta.dirname));
const root = installation?.root ?? dirname(import.meta.dirname);
const manifestFile = join(root, 'plugin.json');
const runtimeFile = join(root, 'scripts', 'mcp-runtime.mjs');

// Antigravity can start MCP in the plugin directory. An update replaces that
// directory, and Node needs a valid working directory before starting a Worker.
process.chdir(homedir());

// Use the installer's lock when loading from a native plugin directory.
function readInstalled(action, signal) {
  return installation ? withLock(installation.profile, action, signal) : action();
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

function initialize(params) {
  const { name, version } = JSON.parse(readFileSync(manifestFile, 'utf8'));
  // Antigravity App advertises MCP Apps support; the CLI and ACP do not.
  desktop = Object.hasOwn(params?.capabilities?.extensions ?? {}, 'io.modelcontextprotocol/ui');
  return { result: {
    protocolVersion: versions.includes(params?.protocolVersion) ? params.protocolVersion : versions[0],
    capabilities: { tools: { listChanged: true } },
    serverInfo: { name, version }
  } };
}

function unavailable(method) {
  return method === 'tools/list' ? { result: { tools: [] } } :
    { error: { code: -32602, message: 'The polish_reply tool is unavailable.' } };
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
      if (method === 'initialize' || !installationEnabled(installation)) {
        reply.resolve(method === 'initialize' ? initialize(params) : unavailable(method));
        loaded();
        return;
      }
      const worker = new Worker(runtimeFile, {
        workerData: { method, params, args: process.argv.slice(2), desktop, installation }, stdout: true, stderr: true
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
    if (signal.aborted) return;
    if (method === 'initialize') fail(id, -32603, 'Could not read the agy-polish installation.');
    else if (!installationEnabled(installation)) write({ id, ...unavailable(method) });
    else fail(id, -32603, 'Could not load the installed agy-polish runtime.');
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
    case 'ping':
      write({ id, result: {} });
      break;
    case 'initialize':
    case 'tools/list':
    case 'tools/call':
      void call(id, method, params);
      break;
    default:
      fail(id, -32601, 'Method not found');
  }
});

const watched = [manifestFile, settingsPath()];
if (installation?.global) watched.push(join(installation.profile, 'config.json'));
for (const path of watched) {
  watchFile(path, { interval: 500, persistent: false }, (current, previous) => {
    if (initialized && (current.nlink !== previous.nlink || current.ino !== previous.ino ||
      current.ctimeMs !== previous.ctimeMs || current.mtimeMs !== previous.mtimeMs || current.size !== previous.size)) {
      write({ method: 'notifications/tools/list_changed' });
    }
  });
}

function stop() {
  if (stopping) return;
  stopping = true;
  for (const path of watched) unwatchFile(path);
  for (const controller of active.values()) controller.abort();
  lines.close();
  process.stdin.destroy();
}

lines.on('close', stop);
process.stdin.on('error', stop);
process.stdout.on('error', stop);
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, stop);
