import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';

export const agyProfile = () => join(homedir(), '.gemini', 'config');
const workspaceNames = ['.agents', '.agent', '_agents', '_agent'];
const geminiConfig = path => basename(path) === 'config' && basename(dirname(path)) === '.gemini';

export function settingsPath() {
  const directory = process.env.CODEX_POLISH_AGY_SETTINGS_DIR || join(agyProfile(), 'agy-polish');
  return resolve(homedir(), directory, 'settings.json');
}

function sameDirectory(candidate, physical) {
  try { return relative(realpathSync.native(candidate), physical) === ''; }
  catch { return false; }
}

function* ancestors(path) {
  for (let current = resolve(path); ; current = dirname(current)) {
    yield current;
    if (current === dirname(current)) return;
  }
}

// Node resolves symlinks in import.meta. Match the host's logical profile to
// the directory containing this copy before changing any installed files.
export function nativeInstallation(root) {
  function install(profile, global, name = basename(root)) {
    const candidate = join(profile, 'plugins', name);
    if (sameDirectory(candidate, root)) return { root: candidate, profile, global };
  }

  const personal = install(agyProfile(), true, 'agy-polish');
  if (personal) return personal;
  const cwd = process.cwd();
  const logicalCwd = process.env.PWD && sameDirectory(process.env.PWD, cwd) ? process.env.PWD : undefined;
  // ACP's --gemini-dir can select a profile outside the child process's HOME.
  for (const hint of [process.argv[1], process.env.PLUGIN_ROOT, logicalCwd]) {
    if (!hint) continue;
    for (const candidate of ancestors(hint)) {
      const plugins = dirname(candidate);
      const profile = dirname(plugins);
      if (basename(plugins) !== 'plugins') continue;
      const global = geminiConfig(profile);
      if (global || workspaceNames.includes(basename(profile))) {
        const match = install(profile, global, basename(candidate));
        if (match) return match;
      }
    }
  }
  const plugins = dirname(root);
  const physical = dirname(plugins);
  if (basename(plugins) === 'plugins') {
    if (geminiConfig(physical)) return install(physical, true);
    if (workspaceNames.includes(basename(physical))) return install(physical, false);
  }
  for (const directory of ancestors(cwd)) {
    for (const name of workspaceNames) {
      const match = install(join(directory, name), false);
      if (match) return match;
    }
  }
  return null;
}

export function installationEnabled(installation) {
  if (!installation) return true;
  const { root, profile, global } = installation;
  try {
    if (JSON.parse(readFileSync(join(root, 'plugin.json'), 'utf8')).name !== 'agy-polish') return false;
    if (!global) return true;
    const config = join(profile, 'config.json');
    // Native installation is enabled by default. An explicit disable writes the override.
    if (!lstatSync(config, { throwIfNoEntry: false })) return true;
    if (!statSync(config).isFile()) return false;
    const data = JSON.parse(readFileSync(config, 'utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
    return (data.plugins?.['agy-polish']?.enabled ?? true) === true;
  } catch {
    return false;
  }
}
