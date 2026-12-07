import { dirname } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { polishInputSchema, polishReply, validInput } from './polish-reply.mjs';
import { eagerPolishAvailable } from './mode-hook-config.mjs';
import { visibleReply, withOriginal } from './reply-display.mjs';

const { method, params, args, desktop } = workerData;
const available = () => eagerPolishAvailable(dirname(import.meta.dirname), args);
const tool = {
  name: 'polish_reply',
  description: 'Polish one Antigravity draft with the local Codex CLI. The first text item is the complete reply, or the original draft if skipped or unsuccessful. A second text item, if present, reports the outcome.',
  inputSchema: polishInputSchema
};

const controller = new AbortController();
parentPort.once('message', () => controller.abort());
parentPort.postMessage({ ready: true });
try {
  if (method === 'tools/list') {
    parentPort.postMessage({ result: { tools: available() ? [tool] : [] } });
  } else if (!available() || params?.name !== tool.name || !validInput(params.arguments)) {
    parentPort.postMessage({ error: { code: -32602, message: 'Invalid polish_reply arguments' } });
  } else {
    const input = params.arguments;
    const draft = desktop && input.trigger === 'explicit' ? visibleReply(input.draft) : input.draft;
    const { text, notice, failed } = await polishReply({ ...input, draft }, { signal: controller.signal, available });
    const display = desktop && !input.body_only && !failed && text !== draft
      ? withOriginal(text, { ...input, draft }) : text;
    const content = [{ type: 'text', text: display }];
    if (notice) content.push({ type: 'text', text: notice });
    parentPort.postMessage({ result: { content, ...(failed && { isError: true }) } });
  }
} finally {
  parentPort.close();
}
