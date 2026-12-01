import { randomUUID } from 'node:crypto';
import { chmodSync, lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const group = 'agy-polish-mode';
export const automaticMode = mode => mode === 'normal' || mode === 'turbo';

function readHooks(root) {
  const path = join(root, 'hooks.json');
  if (!lstatSync(path).isFile()) throw new Error('Expected a regular Antigravity hooks.json');
  return JSON.parse(readFileSync(path, 'utf8'));
}

export function savedModeHook(root) {
  try {
    const enabled = readHooks(root)[group]?.enabled;
    if (enabled !== undefined && typeof enabled !== 'boolean') throw new Error('Invalid mode hook setting');
    return enabled;
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
}

// Write only the plugin's own hook, preserving the other declarations and file permissions.
export function setModeHook(root, enabled) {
  const hooks = readHooks(root);
  const previous = hooks[group].enabled;
  if (previous === enabled) return previous;
  hooks[group].enabled = enabled;
  const path = join(root, 'hooks.json');
  const temp = join(root, '.hooks-' + randomUUID() + '.tmp');
  const mode = lstatSync(path).mode & 0o777;
  try {
    writeFileSync(temp, JSON.stringify(hooks, null, 2) + '\n', { flag: 'wx', mode });
    chmodSync(temp, mode);
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
  return previous;
}
