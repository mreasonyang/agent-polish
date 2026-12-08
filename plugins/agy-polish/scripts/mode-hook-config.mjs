import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, chmodSync, constants, lstatSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

const group = 'agy-polish-mode';
const server = 'agy-polish_agy-polish';
export const managedFlag = '--agy-polish-eager';
export const automaticMode = mode => mode === 'normal' || mode === 'turbo';

function readJson(path, allowEmpty = false) {
  const entry = lstatSync(path);
  if (!entry.isFile()) throw new Error('Expected a regular Antigravity configuration file');
  const raw = readFileSync(path, 'utf8');
  const data = allowEmpty && !raw.trim() ? {} : JSON.parse(raw);
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid Antigravity configuration');
  return { data, mode: entry.mode & 0o777 };
}

function writeJson(path, data, mode, preserveMetadata = false) {
  const temp = join(dirname(path), '.agy-polish-' + randomUUID() + '.tmp');
  try {
    const json = JSON.stringify(data, null, 2) + '\n';
    if (preserveMetadata && process.platform === 'darwin' && lstatSync(path, { throwIfNoEntry: false })) {
      // Node's copyFile drops macOS ACLs. Preserve them on the replacement, including on rollback.
      accessSync(path, constants.W_OK);
      execFileSync('/bin/cp', ['-p', path, temp], { stdio: 'ignore' });
      writeFileSync(temp, json);
    } else {
      writeFileSync(temp, json, { flag: 'wx', mode });
      chmodSync(temp, mode);
    }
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

function mcpConfigPath(profile) {
  const file = join(profile, 'mcp_config.json');
  const entry = lstatSync(file, { throwIfNoEntry: false });
  if (!entry) return file;
  const target = entry.isSymbolicLink() ? realpathSync.native(file) : file;
  if (!lstatSync(target).isFile()) {
    throw new Error('Expected a regular Antigravity MCP configuration file');
  }
  return target;
}

// Compare the existing ancestors as well: uninstall may already have removed the executable.
function canonicalPath(path) {
  try { return realpathSync.native(path); }
  catch (error) {
    if (error.code !== 'ENOENT' || dirname(path) === path) throw error;
    return join(canonicalPath(dirname(path)), basename(path));
  }
}

function ownsServer(entry, script) {
  const args = entry?.args;
  if (entry?.command !== 'node' || !Array.isArray(args) || args.length !== 2 ||
      args[1] !== managedFlag || typeof args[0] !== 'string' || !isAbsolute(args[0])) return false;
  try { return relative(canonicalPath(args[0]), canonicalPath(script)) === ''; }
  catch { return false; }
}

// Use the bundled server's exact name so the existing per-tool permission still applies.
export function prepareEagerPolishTool(root, enabled) {
  const profile = dirname(dirname(root));
  const file = mcpConfigPath(profile);
  let data, mode;
  let existed = true;
  try {
    // Antigravity can create this file with no initial contents.
    ({ data, mode } = readJson(file, true));
  } catch (error) {
    if (!enabled) return;
    if (error.code !== 'ENOENT') throw error;
    existed = false;
    data = {};
    mode = 0o600;
  }
  const hadServers = Object.hasOwn(data, 'mcpServers');
  const servers = hadServers ? data.mcpServers : {};
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) {
    if (!enabled) return;
    throw new Error('Invalid Antigravity MCP servers');
  }
  const args = [join(root, 'scripts', 'mcp-server.mjs'), managedFlag];
  const existing = servers[server];
  const next = enabled ? { command: 'node', args, tools: { polish_reply: { eager: true } } } : undefined;
  if (enabled) {
    if (Object.hasOwn(servers, server)) return;
    servers[server] = next;
  } else {
    if (!ownsServer(existing, args[0])) return;
    delete servers[server];
  }
  data.mcpServers = servers;
  accessSync(dirname(file), constants.W_OK);
  return () => {
    writeJson(file, data, mode, true);
    return () => {
      if (!lstatSync(file, { throwIfNoEntry: false })) return;
      const current = readJson(file, true);
      const entries = current.data.mcpServers;
      // Retain unrelated servers and honor any concurrent edit to this entry.
      if (!entries || typeof entries !== 'object' || Array.isArray(entries) ||
          !isDeepStrictEqual(entries[server], next)) return;
      if (enabled) delete entries[server];
      else entries[server] = existing;
      if (!hadServers && !Object.keys(entries).length) delete current.data.mcpServers;
      if (!existed && !Object.keys(current.data).length) rmSync(file);
      else writeJson(file, current.data, current.mode, true);
    };
  };
}
