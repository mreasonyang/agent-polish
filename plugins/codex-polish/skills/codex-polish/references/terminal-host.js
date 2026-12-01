// Run this function in the current Codex code-mode call. Only Codex starts agy or writes to its terminal.
// The two processes share no stdin. The offline reader watches the private output file.
(async function terminalRewrite(tools, scripts, cwd, input, windows = false) {
  const quote = value => "'" + value.replaceAll("'", windows ? "''" : "'\\''") + "'";
  const local = { workdir: cwd, login: false, tty: true, yield_time_ms: 100, max_output_tokens: 12000,
    ...(windows ? {} : { shell: '/bin/sh' }) };
  const write = (id, chars, wait = 100) => tools.write_stdin({ session_id: id, chars, yield_time_ms: wait, max_output_tokens: 12000 });
  let reader, provider, work, sessionId, close, submission = 'not_sent', answer;
  async function untilReady(process, marker) {
    let output = process.output;
    while (!output.includes(marker)) {
      if (process.session_id == null) throw Error('terminal_start_failed');
      process = await write(process.session_id, '');
      output += process.output;
    }
    if (process.session_id == null) throw Error('terminal_start_failed');
  }
  async function packet(command) {
    let part = await write(reader.session_id, command + '\n');
    let output = part.output, checked = Date.now();
    while (!output.trimEnd().endsWith('\n}')) {
      if (part.session_id == null) throw Error('reader_exited');
      // If agy exited, let the reader drain its spool before reporting incomplete output.
      if (provider?.session_id != null && Date.now() - checked > 15000) {
        provider = await write(provider.session_id, '');
        checked = Date.now();
      }
      part = await write(reader.session_id, provider && provider.session_id == null ? 'eof\n' : 'poll\n', 350);
      output += part.output;
    }
    return JSON.parse(output);
  }
  function decode(page) {
    const bytes = typeof Uint8Array.fromBase64 === 'function' ? Uint8Array.fromBase64(page.data)
      : Uint8Array.from(atob(page.data), c => c.charCodeAt(0));
    if (page.encoding !== 'base64' || bytes.length !== page.bytes) throw Error('invalid_transfer');
    return decodeURIComponent(Array.from(bytes, b => '%' + b.toString(16).padStart(2, '0')).join(''));
  }
  try {
    reader = await tools.exec_command({ ...local, cmd: 'node ' + quote(scripts + '/terminal_turn.mjs') });
    await untilReady(reader, 'input_ready');
    let action = await packet(JSON.stringify(input));
    for (;;) {
      if (action.op === 'error') throw Error(action.reason);
      if (action.op === 'start') {
        work = action;
        provider = await tools.exec_command({ ...local, cmd: action.command, shell: action.shell, workdir: action.workspace });
        await untilReady(provider, 'acp_console_ready');
      } else {
        const op = action.op;
        let frame;
        if (op === 'prompt' || op === 'result') {
          let data = decode(action);
          while (action.more) {
            action = await packet('next');
            if (action.op === 'error') throw Error(action.reason);
            if (action.op !== op) throw Error('invalid_transfer');
            data += decode(action);
          }
          if (op === 'result') { answer = data; close = action.close; break; }
          frame = data;
          sessionId = JSON.parse(frame).params.sessionId;
        } else if (op === 'send') frame = JSON.stringify(action.frame);
        else throw Error('invalid_action');

        if (provider?.session_id == null) throw Error('acp_incomplete');
        if (op === 'prompt') submission = 'unknown';
        const endOfLine = work.windows ? '\u001b[0;0;10;1;0;1_' : '\n';
        for (let i = 0; i < frame.length;) {
          let end = Math.min(i + 8192, frame.length);
          if (end < frame.length && /[\uD800-\uDBFF]/.test(frame[end - 1])) end--;
          provider = await write(provider.session_id, frame.slice(i, end) + (end === frame.length ? endOfLine : ''));
          i = end;
        }
        if (op === 'prompt') submission = 'sent';
      }
      action = await packet('next');
    }
  } catch (error) {
    return { reason: /^[a-z][a-z0-9_]{0,60}$/.test(error.message) ? error.message : 'terminal_turn_failed', submission };
  } finally {
    if (!close && answer === undefined && submission === 'sent') {
      close = { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } };
    }
    if (close && provider?.session_id != null) {
      try { provider = await write(provider.session_id, JSON.stringify(close) + (work.windows ? '\u001b[0;0;10;1;0;1_' : '\n')); } catch {}
    }
    if (provider?.session_id != null) {
      try {
        provider = await write(provider.session_id, '\u0003', 1000);
        if (provider.session_id != null) await write(provider.session_id, '', 1000);
      } catch {}
    }
    if (reader?.session_id != null) {
      try {
        let stopped = await write(reader.session_id, answer === undefined ? 'stop\n' : 'next\n', 1000);
        if (stopped.session_id != null) stopped = await write(stopped.session_id, '', 1000);
        if (stopped.exit_code === 0) work = null;
      } catch {}
    }
    if (work) {
      await tools.exec_command({ ...local, tty: false, cmd: 'node ' + quote(scripts + '/acp_workspace.mjs') +
        ' --dispose ' + quote(work.workspace) + ' ' + quote(work.cleanup_token) });
    }
  }
  return { markdown: answer };
})
