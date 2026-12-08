// A local reader for the Codex terminal. Only the host has the agy process handle.
import { isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { runtimeStatus, workflowPolicy } from '../../../hooks/preferences.mjs';
import { confirmPromptConfig, renderCompletedText } from './acp_answer.mjs';
import { catalog, nextConfigStep } from './acp_models.mjs';
import { promptFrame } from './acp_payload.mjs';
import { readACP } from './acp_reader.mjs';
import { windowsAcpLaunchCommand } from './acp_windows_io.mjs';
import { dispose, prepareWorkspace, readOutput } from './acp_workspace.mjs';
import { isMain, record } from './cli_io.mjs';
import { previousReply } from './previous_reply.mjs';
import { primaryMaterial, selectedMaterial, validateSourceText } from './rewrite_material.mjs';

function targetMaterial(cwd, input) {
  let source = input;
  let turnsBack = input.turns_back;
  let label = input.source_label;
  let noHistory = input.no_history;
  if (turnsBack !== undefined) {
    if (input.trigger !== 'explicit' || !Number.isSafeInteger(turnsBack) || turnsBack < 1 ||
        input.selection_only || ['selection', 'draft', 'question', 'source_label'].some(key => key in input)) throw Error('invalid_target');
    source = previousReply(cwd, { turnsBack, noHistory: true, requireGpt: input.require_gpt });
    if (!source) {
      if (input.require_gpt || !record(input.fallback)) throw Error('previous_reply_unavailable');
      source = input.fallback;
      turnsBack = undefined;
      noHistory = true;
      label = 'quoted';
    } else {
      turnsBack = source.turns_back ?? turnsBack;
      label = source.source_label;
    }
  } else if (input.require_gpt || input.fallback !== undefined) throw Error('invalid_target');

  if ('selection' in source) {
    if (input.trigger !== 'explicit' || 'question' in source || 'draft' in source) throw Error('invalid_target');
    const { draft } = selectedMaterial({ selection: source.selection });
    return { primary: { selection: draft }, draft, selection: true, label: 'quoted', noHistory: true };
  }
  if (input.selection_only) throw Error('invalid_target');
  const primary = primaryMaterial({ question: source.question, draft: source.draft });
  return { primary, draft: primary.draft, label, turnsBack, noHistory };
}

function launchOptions(agy) {
  if (process.platform === 'win32') {
    return { shell: join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
      command: windowsAcpLaunchCommand(agy), windows: true };
  }
  const quoted = "'" + agy.replaceAll("'", "'\\''") + "'";
  return { shell: '/bin/sh', windows: false, command: "unset OPENAI_API_KEY\nstty -icanon -echo -ixon -icrnl -onlcr isig intr '^C' min 1 time 0 && printf 'acp_console_ready\\n' && exec " +
    quoted + ' acp --agent codex-polish-editor --sandbox >> provider-output.jsonl' };
}

const request = (id, method, params) => ({ jsonrpc: '2.0', id, method, params });
const send = frame => ({ op: 'send', frame });

export async function* terminalTurn(cwd, input, { signal, providerExited } = {}) {
  if (!isAbsolute(cwd) || !record(input)) throw Error('invalid_input');
  if (input.show_original === true) {
    const back = input.turns_back ?? 1;
    if (!Number.isSafeInteger(back) || back < 1 || Object.keys(input).some(k => !['show_original', 'turns_back'].includes(k)))
      throw Error('invalid_target');
    const target = previousReply(cwd, { turnsBack: back, noHistory: true, showOriginal: true });
    if (!target) throw Error('previous_reply_unavailable');
    yield { op: 'result', body: target.original };
    return;
  }
  if (!['auto', 'explicit'].includes(input.trigger) ||
      (input.display_language !== undefined && !['zh','en'].includes(input.display_language)) ||
      (input.source_label !== undefined && !['gpt','quoted'].includes(input.source_label)) ||
      ['selection_only','body_only','no_history','require_gpt'].some(key => key in input && typeof input[key] !== 'boolean'))
    throw Error('invalid_input');
  const trigger = input.trigger, selectionOnly = Boolean(input.selection_only);
  if (input.rewrite_request !== undefined) {
    if (trigger !== 'explicit' || selectionOnly) throw Error('invalid_input');
    validateSourceText(input.rewrite_request);
  }
  const route = input.route ?? 'acp';
  const policy = workflowPolicy({ trigger, route, selectionOnly, noHistory: input.no_history || 'selection' in input });
  if (policy.action !== 'accept') throw Error(policy.reason);
  const target = targetMaterial(cwd, input);
  const status = runtimeStatus(undefined, trigger, { selectionOnly, noHistory: target.noHistory });
  const model = status.gemini_model, thinkingLevel = status.gemini_thinking_level;
  const launch = launchOptions(status.agy_path);
  const work = prepareWorkspace({ cwd, trigger, selectionOnly });
  let state, offset = 0, sessionId;
  // Keep incomplete lines and their phase across reads. No ACP data is read from another turn.
  async function* response(id) {
    let result;
    for (;;) {
      signal?.throwIfAborted();
      const page = readOutput(work.workspace, work.cleanup_token, offset);
      if (!page.text) {
        if (result) return result;
        if (providerExited?.()) throw Error('acp_incomplete');
        await delay(40);
        continue;
      }
      offset = page.next_offset;
      const parsed = readACP(state, page.text, { pendingId: id, sessionId });
      state = parsed.state;
      if (state.reason) throw Error(state.reason);
      for (const event of parsed.events) {
        if (event.type === 'request') {
          const reply = event.method === 'session/request_permission'
            ? { result: { outcome: { outcome: 'cancelled' } } }
            : { error: { code: -32601, message: 'Method not supported' } };
          yield send({ jsonrpc: '2.0', id: event.id, ...reply });
        } else if (event.type === 'response') result = event.result;
        else if (event.type === 'config' && id === 6) confirmPromptConfig(event, model, thinkingLevel);
      }
    }
  }

  try {
    yield { op: 'start', workspace: work.workspace, cleanup_token: work.cleanup_token, ...launch };
    yield send(request(1, 'initialize', { protocolVersion: 1, clientCapabilities: {} }));
    const init = yield* response(1);
    if (status.google_auth_method !== 'existing-session') {
      if (!init.authMethods?.some(method => method.id === status.google_auth_method)) throw Error('acp_auth_failed');
      yield send(request(2, 'authenticate', { methodId: status.google_auth_method }));
      yield* response(2);
    }
    yield send(request(3, 'session/new', { cwd: work.workspace, mcpServers: [] }));
    let id = 3, result = yield* response(id);
    sessionId = result.sessionId;
    for (;;) {
      const step = nextConfigStep(catalog(result.configOptions), model, BigInt(id), thinkingLevel);
      if (step.next === 'submit_prompt') break;
      id = step.next === 'set_model' ? 4 : 5;
      yield send(request(id, 'session/set_config_option', { sessionId, configId: step.config_id, value: step.value }));
      result = yield* response(id);
    }
    const payload = { sessionId, ...target.primary };
    if (input.rewrite_request !== undefined) payload.rewrite_request = input.rewrite_request;
    // This rechecks the mode, route, model, thinking level, source and editor role immediately before submission.
    const pinned = { trigger, route, rewriteMode: status.rewrite_mode, model, thinkingLevel, selectionOnly, noHistory: target.noHistory };
    const frame = await promptFrame(payload, cwd, { ...pinned, editorRoleFile: work.editor_role_file,
      selection: target.selection && !selectionOnly, turnsBack: target.turnsBack });
    yield { op: 'prompt', body: JSON.stringify(frame), checkBeforeLastPage() {
      const current = workflowPolicy(pinned);
      if (current.action !== 'accept') throw Error(current.reason);
    } };
    yield* response(6);
    const markdown = renderCompletedText(state.text, { draft: target.draft, question: target.primary.question,
      source_label: target.label, display_language: input.display_language }, {
      cwd, selection: target.selection, turnsBack: target.turnsBack, trigger, bodyOnly: input.body_only });
    const close = init.agentCapabilities?.sessionCapabilities?.close ? request(7, 'session/close', { sessionId }) : undefined;
    yield { op: 'result', body: markdown, close };
  } finally { dispose(work.workspace, work.cleanup_token); }
}

// The TUI previews shell stdout even when the surrounding code-mode call never prints it.
// Only material crossing that boundary needs encoding. Page raw bytes at UTF-8 boundaries.
export function* terminalPackets(action) {
  if (action.body === undefined) { yield action; return; }
  const bytes = Buffer.from(action.body);
  for (let start = 0; start < bytes.length;) {
    let end = Math.min(start + 6144, bytes.length);
    while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;
    if (start && end === bytes.length) action.checkBeforeLastPage?.();
    yield { op: action.op, bytes: end - start, more: end < bytes.length, encoding: 'base64',
      data: bytes.toString('base64', start, end), ...(end === bytes.length && action.close ? { close: action.close } : {}) };
    start = end;
  }
}

if (isMain(import.meta.url)) {
  const tty = process.stdin.isTTY;
  if (tty) process.stdin.setRawMode(true);
  const lines = createInterface({ input: process.stdin, terminal: false, crlfDelay: Infinity });
  const input = lines[Symbol.asyncIterator]();
  const stop = new AbortController();
  let exited = false;
  lines.on('line', line => {
    if (line === 'stop') stop.abort(Error('cancelled'));
    if (line === 'eof') exited = true;
  });
  lines.on('close', () => stop.abort(Error('cancelled')));
  try {
    process.stdout.write('input_ready\n');
    const first = await input.next();
    if (first.done) throw Error('invalid_input');
    for await (const action of terminalTurn(process.cwd(), JSON.parse(first.value), { signal: stop.signal, providerExited: () => exited })) {
      for (const packet of terminalPackets(action)) {
        console.log(JSON.stringify(packet, null, 2));
        let ack;
        do { ack = await input.next(); } while (!ack.done && ['poll', 'eof'].includes(ack.value));
        if (ack.done || ack.value !== 'next') throw Error('cancelled');
      }
    }
  } catch (error) {
    const reason = /^[a-z][a-z0-9_]{0,60}$/.test(error.message) ? error.message : 'terminal_turn_failed';
    console.log(JSON.stringify({ op: 'error', reason }, null, 2));
    process.exitCode = 1;
  } finally {
    lines.close();
    if (tty) process.stdin.setRawMode(false);
    process.stdin.unref?.();
  }
}
