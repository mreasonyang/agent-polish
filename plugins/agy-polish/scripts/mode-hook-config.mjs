import { randomUUID } from 'node:crypto';
import { chmodSync, lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

const group = 'agy-polish-mode';
const server = 'agy-polish_agy-polish';
const managedFlag = '--agy-polish-eager';
export const automaticMode = mode => mode === 'normal' || mode === 'turbo';

function readJson(path, allowEmpty = false) {
  const entry = lstatSync(path);
  if (!entry.isFile()) throw new Error('Expected a regular Antigravity configuration file');
  const raw = readFileSync(path, 'utf8');
  const data = allowEmpty && !raw.trim() ? {} : JSON.parse(raw);
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid Antigravity configuration');
  return { data, mode: entry.mode & 0o777 };
}

function writeJson(path, data, mode) {
  const temp = join(dirname(path), '.agy-polish-' + randomUUID() + '.tmp');
  try {
    writeFileSync(temp, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode });
    chmodSync(temp, mode);
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

export function savedModeHook(root) {
  try {
    const enabled = readJson(join(root, 'hooks.json')).data[group]?.enabled;
    if (enabled !== undefined && typeof enabled !== 'boolean') throw new Error('Invalid mode hook setting');
    return enabled;
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
}

// Write only the plugin's own hook, preserving the other declarations and file permissions.
export function setModeHook(root, enabled) {
  const path = join(root, 'hooks.json');
  const { data: hooks, mode } = readJson(path);
  const previous = hooks[group].enabled;
  if (previous === enabled) return previous;
  hooks[group].enabled = enabled;
  writeJson(path, hooks, mode);
  return previous;
}

// AgY 1.5.21 applies eager tool preferences from the profile MCP configuration.
// Use the bundled server's exact name so the existing per-tool permission still applies.
export function setEagerPolishTool(root, enabled) {
  const profile = dirname(dirname(root));
  const file = join(profile, 'mcp_config.json');
  let data, mode;
  try {
    // Antigravity can create this file with no initial contents.
    ({ data, mode } = readJson(file, true));
  } catch (error) {
    if (!enabled) return;
    if (error.code !== 'ENOENT') throw error;
    data = {};
    mode = 0o600;
  }
  const servers = Object.hasOwn(data, 'mcpServers') ? data.mcpServers : {};
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) {
    if (!enabled) return;
    throw new Error('Invalid Antigravity MCP servers');
  }
  const args = [join(root, 'scripts', 'mcp-server.mjs'), managedFlag];
  const existing = servers[server];
  const managed = existing?.command === 'node' && isDeepStrictEqual(existing.args, args);
  if (enabled) {
    if (Object.hasOwn(servers, server)) return;
    servers[server] = { command: 'node', args, tools: { polish_reply: { eager: true } } };
  } else {
    if (!managed) return;
    delete servers[server];
  }
  data.mcpServers = servers;
  writeJson(file, data, mode);
}

export function eagerPolishAvailable(root, argv) {
  if (!argv.includes(managedFlag)) return true;
  try {
    const { data } = readJson(join(dirname(dirname(root)), 'config.json'));
    return data.plugins?.['agy-polish']?.enabled === true && savedModeHook(root) === true;
  } catch {
    return false;
  }
}
