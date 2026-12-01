import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { makeProject, agyName, useTestProfile } from './hook_fixture.mjs';
import { Fixture, REPLY } from './fixture_acp.mjs';
import { terminalPackets, terminalTurn } from '../plugins/codex-polish/skills/codex-polish/scripts/terminal_turn.mjs';
import { readReplyDisplay } from '../plugins/codex-polish/skills/codex-polish/scripts/reply_display.mjs';

const draft = 'PRIVATE-SOURCE-ORIGINAL 🐈 e\u0301.\r\n'.repeat(600);
const base = { trigger: 'explicit', turns_back: 1, rewrite_request: '说人话', display_language: 'zh',
  fallback: { question: 'Explain a cached avatar.', draft } };
const hostSource = readFileSync(new URL('../plugins/codex-polish/skills/codex-polish/references/terminal-host.js', import.meta.url), 'utf8');

function profile(t) {
  const f = makeProject(t);
  useTestProfile(t, f.env.CODEX_HOME);
  mkdirSync(f.settings, { recursive: true });
  const bin = join(f.home, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, agyName), '', { mode: 0o700 });
  const update = { PATH: bin + delimiter + process.env.PATH, CODEX_THREAD_ID: undefined,
    CODEX_POLISH_AGY_AUTH: undefined, CODEX_INTERNAL_ORIGINATOR_OVERRIDE: 'codex-tui' };
  for (const [key, value] of Object.entries(update)) {
    const previous = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  return f;
}

// Only the test host writes the frames. Record exactly what the TUI shell preview would receive.
async function edit(f, scenario, input, { onFrame, signal } = {}) {
  let work, rendered, exited = false;
  const frames = [], previews = [];
  const provider = new Fixture(scenario, line => appendFileSync(join(work, 'provider-output.jsonl'), line));
  const reader = terminalTurn(f.cwd, input, { signal, providerExited: () => exited });
  try {
    for await (const action of reader) {
      const packets = [...terminalPackets(action)];
      previews.push(...packets.map(packet => JSON.stringify(packet)));
      const decoded = packets.filter(part => 'data' in part).map(part => Buffer.from(part.data, 'base64').toString('utf8')).join('');
      if (action.op === 'start') work = action.workspace;
      else if (action.op === 'result') rendered = decoded;
      else {
        const frame = action.op === 'prompt' ? JSON.parse(decoded) : action.frame;
        frames.push(frame);
        onFrame?.(frame);
        provider.handle(frame);
        exited = provider.ended;
      }
    }
  } finally {
    if (work) assert.equal(existsSync(work), false, 'reader removes its private workspace');
  }
  return { frames, previews, rendered };
}

test('quiet terminal sends once, drops thoughts, and renders Unicode source without previewing it', async t => {
  const f = profile(t);
  const { frames, previews, rendered } = await edit(f, 'interleaved', base);
  assert.deepEqual(frames.map(x => x.id), [1, 3, 4, 5, 6]);
  assert.deepEqual(JSON.parse(frames.at(-1).params.prompt[0].text), { ...base.fallback, rewrite_request: '说人话' });
  assert.deepEqual(readReplyDisplay(rendered), { original: draft, visible: REPLY.join('') });
  assert.doesNotMatch(previews.join('\n'), /PRIVATE-SOURCE|Explain a cached avatar|不可交付的思考|另一个会话|\[codex-polish-/);
  assert.ok(previews.filter(x => x.includes('"op":"prompt"')).length > 1);
  assert.ok(previews.filter(x => x.includes('"op":"result"')).length > 1);
});

test('a permission request during the prompt is declined and strict selections keep only the requested text', async t => {
  const { frames, rendered } = await edit(profile(t), 'permission-then-text', {
    trigger: 'explicit', selection_only: true, selection: draft, body_only: true,
  });
  assert.equal(rendered, REPLY.join(''));
  assert.deepEqual(JSON.parse(frames.find(f => f.id === 6).params.prompt[0].text), { draft });
  assert.deepEqual(frames.at(-1).result, { outcome: { outcome: 'cancelled' } });
});

test('a missing index cannot use a fallback labeled as a verified GPT source', async t => {
  const f = profile(t);
  await assert.rejects(edit(f, 'ok', { ...base, require_gpt: true }), /previous_reply_unavailable/);
  await assert.rejects(edit(f, 'ok', { trigger: 'explicit', selection_only: true, selection: draft, rewrite_request: 'extra' }), /invalid_input/);
});

test('original lookup without an index finishes locally before starting a provider', async t => {
  const f = profile(t);
  const reader = terminalTurn(f.cwd, { show_original: true, turns_back: 1 });
  await assert.rejects(reader.next(), { message: 'previous_reply_unavailable' });
  await assert.rejects(terminalTurn(f.cwd, { show_original: true, turns_back: 0 }).next(), /invalid_target/);
});

test('turning off while selecting the model prevents the first draft submission', async t => {
  const f = profile(t);
  const frames = [];
  await assert.rejects(edit(f, 'ok', base, { onFrame(frame) {
    frames.push(frame.id);
    if (frame.id === 5) writeFileSync(f.mode, 'off');
  } }), /trigger_mode/);
  assert.deepEqual(frames, [1, 3, 4, 5]);
  await assert.rejects(terminalTurn(f.cwd, base).next(), /trigger_mode/);
});

test('a large prepared frame cannot finish transferring to the host after switching Off', async t => {
  const f = profile(t);
  let work, checked = false;
  const provider = new Fixture('ok', line => appendFileSync(join(work, 'provider-output.jsonl'), line));
  for await (const action of terminalTurn(f.cwd, base)) {
    if (action.op === 'start') work = action.workspace;
    else if (action.op === 'send') provider.handle(action.frame);
    else {
      const pages = terminalPackets(action);
      assert.equal(pages.next().value.more, true);
      writeFileSync(f.mode, 'off');
      assert.throws(() => [...pages], /trigger_mode/);
      checked = true;
      break;
    }
  }
  assert.ok(checked);
  assert.equal(existsSync(work), false);
});

test('incomplete output, a model change and cancellation never deliver partial text or submit twice', async t => {
  const f = profile(t);
  for (const [scenario, reason] of [['model-drift','acp_model_unavailable'],['truncated','acp_incomplete'],['refused','acp_incomplete'],['stalled','cancelled']]) {
    const stop = new AbortController();
    let count = 0;
    await assert.rejects(edit(f, scenario, base, { signal: stop.signal, onFrame(frame) {
      if (frame.id === 6) {
        count++;
        if (scenario === 'stalled') stop.abort(Error('cancelled'));
      }
    } }), { message: reason });
    assert.equal(count, 1);
  }
});

test('host pages join losslessly on both terminal line endings and a failed close preserves a completed edit', async t => {
  const f = profile(t);
  const run = runInNewContext(hostSource, { Uint8Array, atob });
  for (const windows of [false, true]) {
    const ending = windows ? '\u001b[0;0;10;1;0;1_' : '\n';
    const prompt = JSON.stringify({ jsonrpc: '2.0', method: 'session/prompt', id: 6, params: { sessionId: 's', prompt: [{ text: draft }] } });
    const packets = [{ op: 'start', workspace: f.cwd, shell: 'fixture', command: 'fixture', windows },
      ...terminalPackets({ op: 'prompt', body: prompt }), ...terminalPackets({ op: 'result', body: 'final', close: { id: 7, method: 'session/close' } })];
    const directWrites = [];
    let stopped = false;
    const result = await run({
      async exec_command(call) {
        const provider = call.cmd === 'fixture';
        return { session_id: provider ? 2 : 1, output: provider ? 'acp_console_ready\n' : 'input_ready\n' };
      },
      async write_stdin({session_id, chars}) {
        if (session_id === 1) {
          if (packets.length) return { session_id: 1, output: JSON.stringify(packets.shift(), null, 2) + '\n' };
          stopped = true;
          return { exit_code: 0, output: '' };
        }
        if (chars.startsWith('{"id":7,')) throw Error('session_already_closed');
        if (chars === '\u0003') return { exit_code: 0, output: '' };
        directWrites.push(chars);
        return { session_id: 2, output: '' };
      },
    }, f.cwd, f.cwd, base, windows);
    assert.equal(result.markdown, 'final');
    assert.equal(directWrites.join(''), prompt + ending);
    assert.ok(directWrites.every(s => s.isWellFormed()));
    assert.ok(stopped);
  }
});
