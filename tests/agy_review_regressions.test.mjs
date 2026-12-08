import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { withLock } from '../plugins/agy-polish/scripts/directory-lock.mjs';
import { isolatedHosts, reversePlugin, root, shellQuote, until, write } from './host_fixture.mjs';

// Optionally replay the same lifecycle using a specific native agy and released plugin.
const nativeAgy = process.env.AGY_REVIEW_BIN;
const legacyPlugin = process.env.AGY_REVIEW_LEGACY_PLUGIN;
const suite = (name, fn) => test(name, { skip: process.platform === 'win32' && 'uses POSIX host fixtures' }, fn);
const managedName = 'agy-polish_agy-polish';
const sample = { question: 'How can I retry?', draft: 'Reuse the same identifier.', trigger: 'explicit' };
const rewritten = 'Retry with the same ID.';
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));

function installedHome(t, { source = reversePlugin, profileLink = false, pluginsLink = false, reply = rewritten, scenario = 'success' } = {}) {
  const box = isolatedHosts(t, { agy: !nativeAgy, reply, scenario });
  const agy = join(box.env.PATH, 'agy');
  if (nativeAgy) fs.copyFileSync(nativeAgy, agy, fs.constants.COPYFILE_FICLONE);
  const profile = join(box.home, '.gemini', 'config');
  if (profileLink) {
    const target = join(box.base, 'external preferences');
    fs.mkdirSync(dirname(profile), { recursive: true });
    fs.mkdirSync(target);
    fs.symlinkSync(target, profile, 'dir');
  }
  if (pluginsLink) {
    const target = join(box.base, 'plugin-storage');
    fs.mkdirSync(profile, { recursive: true });
    fs.mkdirSync(target);
    fs.symlinkSync(target, join(profile, 'plugins'), 'dir');
  }
  function run(command, args) {
    const result = box.run(command, args);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    return result.stdout;
  }
  const plugin = (...args) => run(agy, ['plugin', ...args]);
  plugin('install', source);
  const install = join(profile, 'plugins', 'agy-polish');
  const settings = (...args) => run(process.execPath, [join(install, 'skills/polish-settings/scripts/settings.mjs'), ...args]);
  const mode = value => assert.equal(JSON.parse(settings('set', '--mode', value)).mode, value);
  const update = () => run(process.execPath, [join(root, 'scripts/agy-cli.mjs'), 'update']);
  const bundled = read(join(install, 'mcp_config.json')).mcpServers['agy-polish'].args
    .map(arg => arg.replaceAll('${PLUGIN_ROOT}', install));
  const managed = () => read(join(profile, 'mcp_config.json')).mcpServers[managedName].args;
  const submissions = () => box.records().filter(row => row.kind === 'exec-start' || row.method === 'turn/start').length;
  const lastDraft = () => {
    const edit = box.records().findLast(row => row.kind === 'exec');
    assert.ok(edit, 'Codex fixture did not receive a draft');
    return JSON.parse(edit.prompt).draft;
  };
  return { ...box, runResult: box.run, run, update, plugin, profile, install, settings, mode, bundled, managed, submissions, lastDraft };
}

function session(box, args, { cwd = box.install, desktop = false } = {}) {
  const child = spawn(process.execPath, args, { env: box.env, cwd, stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const frames = [];
  createInterface({ input: child.stdout }).on('line', line => frames.push(JSON.parse(line)));
  const closed = new Promise(resolve => child.once('close', resolve));
  box.onCleanup(async () => { child.kill('SIGKILL'); await closed; });
  let id = 0;
  function send(method, params, requestId) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params }) + '\n');
  }
  async function request(method, params) {
    const requestId = ++id;
    send(method, params, requestId);
    return until(() => {
      const frame = frames.find(item => item.id === requestId);
      if (!frame) assert.equal(child.exitCode ?? child.signalCode, null, stderr);
      return frame;
    }, () => `Timed out waiting for ${method} (${requestId}). ${stderr}`, 8000);
  }
  const handshake = {
    protocolVersion: '2025-11-25', clientInfo: { name: 'review-test', version: '1' },
    capabilities: desktop ? { extensions: { 'io.modelcontextprotocol/ui': {} } } : {}
  };
  async function initialize() {
    const reply = await request('initialize', handshake);
    assert.equal(reply.result?.serverInfo.name, 'agy-polish', JSON.stringify(reply));
    send('notifications/initialized');
  }
  async function tools() {
    const reply = await request('tools/list');
    assert.ok(Array.isArray(reply.result?.tools), JSON.stringify(reply));
    return reply.result.tools.map(tool => tool.name);
  }
  const call = (input = sample) => request('tools/call', { name: 'polish_reply', arguments: input });
  const changes = () => frames.filter(frame => frame.method === 'notifications/tools/list_changed').length;
  return { child, frames, changes, closed, handshake, initialize, request, send, tools, call };
}

function body(frame) {
  assert.ok(!frame.error && !frame.result?.isError, JSON.stringify(frame));
  return frame.result.content[0].text;
}

function skipped(frame, draft = sample.draft) {
  if (!frame.error) assert.equal(frame.result.content[0].text, draft);
}

for (const mode of ['normal', 'turbo']) {
  suite(`native default enable exposes and runs the managed tool in ${mode} mode`, async t => {
    const box = installedHome(t);
    const config = join(box.profile, 'config.json');
    if (mode === 'turbo') {
      const data = fs.existsSync(config) ? read(config) : {};
      data.plugins = { ...data.plugins, 'unrelated-plugin': { enabled: false } };
      write(config, JSON.stringify(data));
    }
    const stored = fs.existsSync(config) ? read(config).plugins?.['agy-polish']?.enabled : undefined;
    assert.equal(stored, undefined, 'this case requires a default-enabled installation');
    assert.equal(JSON.parse(box.plugin('list', '--json')).find(row => row.name === 'agy-polish').enabled, true);
    box.mode(mode);
    const mcp = session(box, box.managed());
    await mcp.initialize();
    assert.deepEqual(await mcp.tools(), ['polish_reply']);
    assert.equal(body(await mcp.call({ ...sample, trigger: 'auto' })), rewritten);
    assert.equal(box.submissions(), 1);
  });
}

for (const entry of ['bundled', 'managed']) {
  suite(`existing ${entry} connection respects disable, enable and uninstall`, async t => {
    const box = installedHome(t);
    box.mode('turbo');
    box.plugin('enable', 'agy-polish');
    const mcp = session(box, entry === 'managed' ? box.managed() : box.bundled);
    await mcp.initialize();
    assert.equal(body(await mcp.call()), rewritten);
    box.plugin('disable', 'agy-polish');
    skipped(await mcp.call());
    assert.equal(box.submissions(), 1, 'disabled plugin submitted another draft');
    assert.deepEqual(await mcp.tools(), []);
    box.plugin('enable', 'agy-polish');
    assert.deepEqual(await mcp.tools(), ['polish_reply']);
    assert.equal(body(await mcp.call()), rewritten);
    box.plugin('uninstall', 'agy-polish');
    skipped(await mcp.call());
    assert.equal(box.submissions(), 2, 'uninstalled plugin submitted another draft');
    assert.deepEqual(await mcp.tools(), []);
  });
}

suite('a symlinked plugins directory keeps the native disabled state in existing MCP connections', async t => {
  const box = installedHome(t, { pluginsLink: true });
  const mcp = session(box, box.bundled);
  await mcp.initialize();
  assert.equal(body(await mcp.call()), rewritten);
  box.plugin('disable', 'agy-polish');
  assert.deepEqual(await mcp.tools(), []);
  skipped(await mcp.call());
  assert.equal(box.submissions(), 1);
});

suite('a locked symlinked MCP configuration prevents native update before changing the plugin', t => {
  if (process.platform !== 'darwin') return t.skip('requires macOS file immutability flags');
  const box = installedHome(t, { source: legacyPlugin || reversePlugin });
  box.mode('turbo');
  const file = join(box.profile, 'mcp_config.json');
  const target = join(box.base, 'locked-mcp.json');
  fs.renameSync(file, target);
  fs.symlinkSync(target, file);
  const oldConfig = fs.readFileSync(target, 'utf8');
  const hook = join(box.install, 'hooks.json');
  const oldHook = fs.readFileSync(hook, 'utf8');
  const oldVersion = read(join(box.install, 'plugin.json')).version;
  const oldInode = fs.statSync(box.install).ino;
  execFileSync('/usr/bin/chflags', ['uchg', target]);
  try {
    const updated = box.runResult(process.execPath, [join(root, 'scripts/agy-cli.mjs'), 'update', '--hook', 'off']);
    assert.equal(updated.status, 1, updated.stdout);
    assert.match(updated.stderr, /Could not update Antigravity MCP settings/);
    assert.equal(fs.statSync(box.install).ino, oldInode);
    assert.equal(read(join(box.install, 'plugin.json')).version, oldVersion);
    assert.equal(fs.readFileSync(hook, 'utf8'), oldHook);
    assert.equal(fs.readFileSync(target, 'utf8'), oldConfig);
    assert.equal(fs.readlinkSync(file), target);
  } finally {
    execFileSync('/usr/bin/chflags', ['nouchg', target]);
  }
});

suite('failed native installation restores the managed entry without replacing unrelated configuration', t => {
  const box = installedHome(t);
  box.mode('turbo');
  const agy = join(box.env.PATH, 'agy');
  const original = agy + '-fixture';
  fs.renameSync(agy, original);
  write(agy, '#!/bin/sh\nif [ "$1" = plugin ] && [ "$2" = install ]; then exit 1; fi\nexec ' + shellQuote(original) + ' "$@"\n');
  fs.chmodSync(agy, 0o755);
  let config = join(box.profile, 'mcp_config.json');
  if (process.platform === 'darwin') {
    const target = join(box.base, 'external-mcp.json');
    fs.renameSync(config, target);
    fs.symlinkSync(target, config);
    config = target;
  }
  const originalConfig = read(config);
  originalConfig.mcpServers[managedName].timeoutSeconds = 90;
  originalConfig.mcpServers.other = { command: 'unrelated-server' };
  write(config, JSON.stringify(originalConfig));
  fs.chmodSync(config, 0o640);
  const acl = () => execFileSync('/bin/ls', ['-lne', config], { encoding: 'utf8' })
    .split('\n').map(line => line.trim()).filter(line => /^\d+:/.test(line));
  let originalAcl;
  if (process.platform === 'darwin') {
    execFileSync('/bin/chmod', ['+a', 'user:nobody deny read', config]);
    const nobody = execFileSync('/usr/bin/dsmemberutil', ['getuuid', '-U', 'nobody'], { encoding: 'utf8' }).trim();
    originalAcl = acl();
    assert.ok(originalAcl.some(line => line.endsWith(`: ${nobody} deny read`)));
  }
  const oldHook = read(join(box.install, 'hooks.json'));
  const failed = box.runResult(process.execPath, [join(root, 'scripts/agy-cli.mjs'), 'update', '--hook', 'off']);
  assert.equal(failed.status, 1, failed.stdout);
  assert.match(failed.stderr, /agy plugin install failed/);
  assert.deepEqual(read(config), originalConfig);
  assert.equal(fs.statSync(config).mode & 0o777, 0o640);
  if (originalAcl) assert.deepEqual(acl(), originalAcl);
  assert.deepEqual(read(join(box.install, 'hooks.json')), oldHook);
});

suite('the already-open eager connection accepts explicit edits after Turbo changes to Manual', async t => {
  const box = installedHome(t);
  box.mode('turbo');
  box.plugin('enable', 'agy-polish');
  const mcp = session(box, box.managed());
  await mcp.initialize();
  assert.equal(body(await mcp.call({ ...sample, trigger: 'auto' })), rewritten);
  box.mode('manual');
  assert.deepEqual(await mcp.tools(), ['polish_reply']);
  assert.equal(body(await mcp.call()), rewritten);
  skipped(await mcp.call({ ...sample, trigger: 'auto' }));
  box.mode('off');
  skipped(await mcp.call());
  skipped(await mcp.call({ ...sample, trigger: 'auto' }));
  assert.equal(box.submissions(), 2);
});

// Hold the actual config/read RPC in front of the Codex fixture. The draft has
// not been sent at this point. Release after the native lifecycle command exits.
function pauseProviderRead(box) {
  const launcher = join(box.env.PATH, 'codex');
  const fixture = launcher + '-fixture';
  const proxy = join(box.base, 'pause-provider.mjs');
  const started = join(box.base, 'config-read');
  const release = join(box.base, 'continue');
  fs.renameSync(launcher, fixture);
  write(proxy, `import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
const [fixture, started, release, ...args] = process.argv.slice(2);
const child = spawn(fixture, args, { stdio: ['pipe', 'inherit', 'inherit'] });
for await (const line of createInterface({ input: process.stdin })) {
  if (JSON.parse(line).method === 'config/read') {
    fs.writeFileSync(started, '');
    while (!fs.existsSync(release)) await sleep(15);
  }
  child.stdin.write(line + '\\n');
}
child.stdin.end();
`);
  write(launcher, [
    '#!/bin/sh',
    'if [ "$1" = app-server ]; then',
    '  exec ' + [process.execPath, proxy, fixture, started, release].map(shellQuote).join(' ') + ' "$@"',
    'fi',
    'exec ' + shellQuote(fixture) + ' "$@"', ''
  ].join('\n'));
  fs.chmodSync(launcher, 0o755);
  return { started, release };
}

for (const action of ['disable', 'uninstall']) {
  suite(`native ${action} during config/read prevents submission of the in-flight explicit draft`, async t => {
    const box = installedHome(t);
    const barrier = pauseProviderRead(box);
    const mcp = session(box, box.bundled);
    await mcp.initialize();
    const pending = mcp.call();
    try {
      await until(() => fs.existsSync(barrier.started), 'Codex fixture never received config/read');
      box.plugin(action, 'agy-polish');
    } finally {
      write(barrier.release, '');
    }
    const frame = await pending;
    assert.equal(box.submissions(), 0, 'draft was submitted after the provider query resumed');
    skipped(frame);
  });
}

suite('MCP notifies a cached tool list after native disable, enable and uninstall', async t => {
  const box = installedHome(t);
  box.mode('normal');
  box.plugin('enable', 'agy-polish');
  const mcp = session(box, box.managed());
  await mcp.initialize();
  assert.deepEqual(await mcp.tools(), ['polish_reply']);
  for (const action of ['disable', 'enable', 'uninstall']) {
    const before = mcp.changes();
    box.plugin(action, 'agy-polish');
    await until(() => mcp.changes() > before, `missing tools/list_changed on ${action}`, 3500);
    assert.deepEqual(await mcp.tools(), action === 'enable' ? ['polish_reply'] : []);
  }
});

for (const disconnect of ['EOF', 'SIGTERM']) {
  const linked = disconnect === 'SIGTERM';
  suite(`MCP handshake waits for the ${linked ? 'linked' : 'native'} profile lock and exits on ${disconnect}`, async t => {
    const box = installedHome(t, { profileLink: linked });
    await withLock(fs.realpathSync(box.profile), async () => {
      const mcp = session(box, box.bundled);
      mcp.send('initialize', mcp.handshake, 'locked-init');
      // Ping is processed after initialize has begun, independently of the lock.
      assert.deepEqual((await mcp.request('ping')).result, {});
      // A second round trip lets an unlocked initialize finish its microtask
      // even if the server read initialize and the first ping in one chunk.
      assert.deepEqual((await mcp.request('ping')).result, {});
      assert.ok(!mcp.frames.some(frame => frame.id === 'locked-init'), 'initialize ignored the install lock');
      if (disconnect === 'EOF') mcp.child.stdin.end();
      else mcp.child.kill('SIGTERM');
      await until(() => mcp.child.exitCode !== null || mcp.child.signalCode !== null,
        'MCP stayed alive while its disconnected handshake waited for the lock', 1500);
    });
  });
}

suite('settings and runtime follow a linked native profile, including direct settings show', async t => {
  const box = installedHome(t, { profileLink: true });
  const direct = box.run(process.execPath, [join(box.install, 'scripts/settings.mjs'), 'show']);
  assert.equal(JSON.parse(direct).mode, 'manual');
  box.mode('turbo');
  assert.equal(read(join(box.install, 'hooks.json'))['agy-polish-mode'].enabled, true);
  const mcp = session(box, box.managed());
  await mcp.initialize();
  assert.equal(body(await mcp.call({ ...sample, trigger: 'auto' })), rewritten);
  box.plugin('disable', 'agy-polish');
  skipped(await mcp.call());
  assert.equal(box.submissions(), 1);
});

suite('installer and runtime preserve linked MCP settings and read linked native plugin settings', async t => {
  const box = installedHome(t);
  box.plugin('enable', 'agy-polish');
  const config = join(box.profile, 'config.json');
  const target = join(box.home, 'user-config.json');
  fs.renameSync(config, target);
  fs.symlinkSync(target, config);
  const mcpConfig = join(box.profile, 'mcp_config.json');
  const mcpTarget = join(box.home, 'user-mcp.json');
  const other = { command: 'fixture-user-server' };
  write(mcpTarget, JSON.stringify({ mcpServers: { other } }));
  fs.chmodSync(mcpTarget, 0o640);
  fs.rmSync(mcpConfig, { force: true });
  fs.symlinkSync(mcpTarget, mcpConfig);
  box.mode('turbo');
  box.update();
  assert.ok(fs.lstatSync(mcpConfig).isSymbolicLink());
  assert.deepEqual(read(mcpTarget).mcpServers.other, other);
  assert.equal(fs.statSync(mcpTarget).mode & 0o777, 0o640);
  const mcp = session(box, box.managed());
  await mcp.initialize();
  assert.equal(body(await mcp.call()), rewritten);
  const native = read(target);
  native.plugins['agy-polish'].enabled = false;
  write(target, JSON.stringify(native));
  skipped(await mcp.call());
  assert.equal(box.submissions(), 1);
  box.mode('manual');
  assert.ok(fs.lstatSync(mcpConfig).isSymbolicLink());
  assert.deepEqual(read(mcpTarget).mcpServers, { other });
});

suite('the same connection rewrites after its original working directory is replaced twice', async t => {
  const box = installedHome(t);
  const mcp = session(box, box.bundled);
  await mcp.initialize();
  for (let update = 0; update < 2; update++) {
    // Keep the old inode allocated so a remove/copy fixture cannot reuse it.
    const fd = fs.openSync(box.install, 'r');
    try {
      box.update();
      assert.notEqual(fs.statSync(box.install).ino, fs.fstatSync(fd).ino);
    } finally {
      fs.closeSync(fd);
    }
    assert.deepEqual(await mcp.tools(), ['polish_reply']);
    assert.equal(body(await mcp.call()), rewritten);
  }
  assert.equal(box.submissions(), 2);
});

suite('repeated updates offer a recovery path while a released MCP process still fails', async t => {
  if (!legacyPlugin) return t.skip('requires AGY_REVIEW_LEGACY_PLUGIN pointing to a released beta.16 plugin');
  const box = installedHome(t, { source: legacyPlugin });
  const old = session(box, box.bundled);
  await old.initialize();
  assert.deepEqual(await old.tools(), ['polish_reply']);
  for (let update = 0; update < 2; update++) {
    const advice = box.update();
    const list = await old.request('tools/list');
    assert.ok(list.error, 'expected the still-running released bootstrap to fail after directory replacement');
    assert.match(advice, /restart|reload/i);
    assert.match(advice, /\/mcp\b/i);
    assert.match(advice, /app|desktop/i);
    if (update > 0) assert.match(advice, /\bif\b|\bstill\b/i, 'a repeated update should qualify the restart advice');
  }
  const fresh = session(box, box.bundled);
  await fresh.initialize();
  assert.equal(body(await fresh.call()), rewritten);
});

suite('a released connection started in a stable cwd uses the upgraded runtime on native disable', async t => {
  if (!legacyPlugin) return t.skip('requires AGY_REVIEW_LEGACY_PLUGIN pointing to a released beta.16 plugin');
  const box = installedHome(t, { source: legacyPlugin });
  box.mode('turbo');
  box.plugin('enable', 'agy-polish');
  const clients = [box.bundled, box.managed()].map(args => session(box, args, { cwd: box.workspace }));
  for (const mcp of clients) {
    await mcp.initialize();
    assert.equal(body(await mcp.call()), rewritten);
  }
  box.update();
  box.plugin('disable', 'agy-polish');
  for (const mcp of clients) {
    skipped(await mcp.call());
    assert.deepEqual(await mcp.tools(), []);
  }
  box.plugin('uninstall', 'agy-polish');
  for (const mcp of clients) skipped(await mcp.call());
  assert.equal(box.submissions(), 2);
});

const details = 'My opening.\n\n<details><summary>View text before the rewrite</summary>\n\nMy own section.\n\n</details>';
suite('desktop sends a user-authored same-title disclosure intact and keeps its exact failed fallback', async t => {
  const box = installedHome(t, { scenario: 'nonzero' });
  const mcp = session(box, box.bundled, { desktop: true });
  await mcp.initialize();
  const frame = await mcp.call({ ...sample, draft: details });
  assert.equal(box.lastDraft(), details);
  assert.equal(frame.result.isError, true);
  assert.equal(frame.result.content[0].text, details);
});

suite('desktop strips released disclosure markup only for an identified previous polished reply', async t => {
  const box = installedHome(t);
  const mcp = session(box, box.bundled, { desktop: true });
  await mcp.initialize();
  assert.equal(body(await mcp.call({ ...sample, draft: details, body_only: true })), rewritten);
  assert.equal(box.lastDraft(), details);
  assert.equal(body(await mcp.call({ ...sample, draft: details, body_only: true, previous_polished_reply: true })), rewritten);
  assert.equal(box.lastDraft(), 'My opening.');
  const auto = await mcp.call({ ...sample, trigger: 'auto', previous_polished_reply: true });
  assert.ok(auto.error || auto.result?.isError, JSON.stringify(auto));
  assert.equal(box.submissions(), 2);
});

suite('polishing a desktop list fence a second time sends only the exact prior rewrite', async t => {
  const list = '- ```js\n  foo()\n  ```';
  const box = installedHome(t, { reply: list });
  const mcp = session(box, box.bundled, { desktop: true });
  await mcp.initialize();
  const previous = body(await mcp.call());
  assert.ok(previous.includes('<details') && previous.includes(sample.draft));
  assert.equal(body(await mcp.call({ ...sample, draft: previous, previous_polished_reply: true, body_only: true })), list);
  assert.equal(box.lastDraft(), list);
});

suite('desktop can delete the uniquely selected passage, including a whole-draft selection', async t => {
  const box = installedHome(t, { reply: '' });
  const mcp = session(box, box.bundled, { desktop: true });
  await mcp.initialize();
  for (const draft of ['prefix REMOVE suffix', 'REMOVE']) {
    assert.equal(body(await mcp.call({
      ...sample, draft, selection: 'REMOVE', rewrite_request: 'Delete the selected passage.', body_only: true
    })), draft.replace('REMOVE', ''));
    assert.equal(box.lastDraft(), 'REMOVE');
  }
  const whole = await mcp.call(sample);
  assert.equal(whole.result.isError, true, 'unsolicited empty whole-reply rewrite must still fail');
  assert.equal(whole.result.content[0].text, sample.draft);
});
