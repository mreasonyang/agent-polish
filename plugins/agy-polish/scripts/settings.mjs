import { randomUUID } from 'node:crypto';
import {
  lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { withWorkspace } from './codex-process.mjs';
import { withCodexAppServer } from './codex-provider.mjs';
import { withLock } from './directory-lock.mjs';
import { automaticMode, setEagerPolishTool, setModeHook } from './mode-hook-config.mjs';

const MODES = ['normal', 'turbo', 'manual', 'off'];
export const DEFAULT_MODEL = 'gpt-6.2-sol';
export const DEFAULT_EFFORT = 'xhigh';
export const FOLLOW_CODEX = 'codex-default';
const EMPTY_SETTINGS = { mode: 'manual', model: null, effort: null };
const own = Object.hasOwn;

function settingsPath() {
  const directory = process.env.CODEX_POLISH_AGY_SETTINGS_DIR || join('.gemini', 'config', 'agy-polish');
  return resolve(homedir(), directory, 'settings.json');
}

function readDocument(file) {
  let value;
  try {
    value = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid polishing settings');
  }
  return value;
}

function validate(key, value) {
  if (key === 'mode' && MODES.includes(value)) return;
  if (key !== 'mode' && (value === null ||
      (typeof value === 'string' && value.trim() === value && value && !/[\x00-\x1f\x7f]/.test(value)))) return;
  throw new Error(`Invalid polishing ${key}`);
}

function preferences(document, legacyDefaults = false) {
  const { mode = legacyDefaults ? 'normal' : EMPTY_SETTINGS.mode, model = null, effort = null } = document;
  validate('mode', mode);
  validate('model', model);
  validate('effort', effort);
  if (legacyDefaults) return { mode, model, effort };
  const editorModel = model === FOLLOW_CODEX ? null : model ?? DEFAULT_MODEL;
  const defaultEffort = editorModel === DEFAULT_MODEL ? DEFAULT_EFFORT : null;
  return { mode, model: editorModel, effort: effort === FOLLOW_CODEX ? null : effort ?? defaultEffort };
}

export function readSettings({ legacyDefaults = false, includeModeConfigured = false } = {}) {
  const document = readDocument(settingsPath());
  const settings = preferences(document, legacyDefaults);
  if (includeModeConfigured) settings.modeConfigured = own(document, 'mode');
  return settings;
}

function withSettingsLock(file, action) {
  // A separate directory also works when the installer already holds the host profile lock.
  const writer = join(dirname(file), '.settings-writer');
  mkdirSync(writer, { recursive: true, mode: 0o700 });
  return withLock(writer, () => action(writer));
}

export async function removeSettings() {
  const file = settingsPath();
  if (!lstatSync(file, { throwIfNoEntry: false })) return;
  await withSettingsLock(file, () => rmSync(file, { force: true }));
}

const lockWait = new Int32Array(new SharedArrayBuffer(4));

function replaceSettings(source, destination) {
  for (let attempts = 0; ; attempts++) {
    try {
      renameSync(source, destination);
      return;
    } catch (error) {
      if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempts === 10) throw error;
      Atomics.wait(lockWait, 0, 0, 20);
    }
  }
}

export async function writeSettings(patch, hookRoot, profileInstall = false) {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new Error('Invalid polishing settings patch');
  }
  const keys = Object.keys(patch);
  for (const key of keys) {
    if (!own(EMPTY_SETTINGS, key)) throw new Error('Unknown polishing setting');
    validate(key, patch[key]);
  }
  if (!keys.length) return readSettings();

  const file = settingsPath();
  return withSettingsLock(file, writer => {
    // Store the choice itself so changing only the model can use that model's default effort.
    const current = readDocument(file);
    const document = { ...EMPTY_SETTINGS, ...current, ...patch };
    const settings = preferences(document);
    const stage = join(writer, randomUUID() + '.tmp');
    try {
      writeFileSync(stage, JSON.stringify(document, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
      const auto = automaticMode(settings.mode);
      const previous = hookRoot && setModeHook(hookRoot, auto);
      try {
        if (profileInstall) setEagerPolishTool(hookRoot, auto);
        replaceSettings(stage, file);
      } catch (error) {
        if (hookRoot) setModeHook(hookRoot, previous);
        if (profileInstall) setEagerPolishTool(hookRoot, previous === true && automaticMode(current.mode));
        throw error;
      }
      return settings;
    } finally {
      rmSync(stage, { force: true });
    }
  });
}

function setFromChat(patch) {
  const root = dirname(import.meta.dirname);
  const profile = dirname(dirname(root));
  // Only change the active plugin's installed copy. Source checkouts and npm packages are immutable.
  const profileInstall = basename(profile) === 'config' && basename(dirname(profile)) === '.gemini';
  const installed = basename(dirname(root)) === 'plugins' && (basename(profile) === '.agents' || profileInstall);
  if (!patch.mode || !installed) return writeSettings(patch);
  return withLock(profile, () => writeSettings(patch, root, profileInstall));
}

export async function listModels({ signal, timeout = 20_000 } = {}) {
  return withWorkspace(({ cwd }) => withCodexAppServer(cwd, { signal, timeout }, async (request) => {
    const { config } = await request('config/read', { includeLayers: false, cwd });
    const providerId = config.model_provider;
    const provider = config.model_providers?.[providerId];
    const hasNativeCatalog = ['openai', 'gcp', 'amazon-bedrock', 'amazon-bedrock-runtime'].includes(providerId);
    const configured = config.model ? {
      id: config.model, name: config.model, efforts: [], defaultEffort: null, isDefault: true
    } : null;
    // Without a catalog a custom Responses endpoint gets Codex's bundled OpenAI picker.
    // The configured model is the only model we can attribute to that endpoint.
    if (provider && !hasNativeCatalog && !provider.model_catalog_url && !config.model_catalog_json) {
      return configured ? [configured] : [];
    }
    const models = new Map();
    const cursors = new Set();
    let cursor;
    do {
      const page = await request('model/list', {
        limit: 100, includeHidden: false, ...(providerId && { modelProvider: providerId }), ...(cursor && { cursor })
      });
      if (!Array.isArray(page.data)) throw new Error('Invalid Codex model catalog');
      for (const model of page.data) {
        if (model?.hidden || typeof model?.id !== 'string' || !model.id) continue;
        models.set(model.id, {
          id: model.id,
          name: model.displayName || model.id,
          efforts: (model.supportedReasoningEfforts ?? []).map((option) => option.reasoningEffort),
          defaultEffort: model.defaultReasoningEffort ?? null,
          isDefault: configured ? model.id === configured.id : model.isDefault === true
        });
      }
      cursor = page.nextCursor;
      if (cursor != null) {
        if (typeof cursor !== 'string' || !cursor || cursors.has(cursor)) throw new Error('Invalid Codex model cursor');
        cursors.add(cursor);
      }
    } while (cursor != null);
    if (configured && !models.has(configured.id)) models.set(configured.id, configured);
    return [...models.values()];
  }));
}

export async function runSettingsCommand([command, ...args]) {
  try {
    let result;
    if (command === 'show' && !args.length) result = readSettings();
    else if (command === 'list-models' && !args.length) result = await listModels();
    else if (command === 'set' && args.length && args.length % 2 === 0) {
      const patch = {};
      for (let i = 0; i < args.length; i += 2) {
        const flag = args[i];
        const value = args[i + 1];
        if (!['--mode', '--model', '--effort'].includes(flag) || value.startsWith('--')) throw new Error('Invalid flag');
        const key = flag.slice(2);
        if (own(patch, key)) throw new Error('Duplicate flag');
        patch[key] = key !== 'mode' && value === 'default' ? null : value;
      }
      result = await setFromChat(patch);
    } else {
      throw new Error('Invalid command');
    }
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  } catch {
    const message = command === 'list-models'
      ? 'Could not list Codex models. Check the local Codex CLI and its sign-in.'
      : 'Could not access reply polishing settings. Use show, list-models, or set with --mode, --model, or --effort.';
    process.stderr.write(message + '\n');
    process.exitCode = 1;
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  await runSettingsCommand(process.argv.slice(2));
}
