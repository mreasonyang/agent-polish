import editorPrompts from './editor-prompts.json' with { type: 'json' };
import { editWithCodex } from './codex-editor.mjs';
import { withWorkspace } from './codex-process.mjs';
import { readSettings } from './settings.mjs';

const outputSchema = {
  type: 'object',
  properties: { reply: { type: 'string' }, complete: { type: 'boolean', enum: [true] } },
  required: ['reply', 'complete'],
  additionalProperties: false
};

export const polishInputSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['question', 'draft', 'trigger'],
  properties: {
    question: { type: 'string', description: 'Current question, or the original question for a referenced reply.' },
    draft: { type: 'string', description: 'Complete draft exactly as written, including code and whitespace.' },
    trigger: { type: 'string', enum: ['auto', 'explicit'] },
    rewrite_request: { type: 'string', description: 'Optional editing directions explicitly supplied by the user.' },
    selection: { type: 'string', minLength: 1, description: 'Optional exact, uniquely occurring passage to edit within the draft.' },
    previous_polished_reply: { type: 'boolean', description: 'For an explicit edit, set true only when draft is a previous polish_reply result with its appended original-text disclosure. Omit for text supplied by the user.' },
    body_only: { type: 'boolean', description: 'Set to true if the user requests only the rewritten body or an exact format.' }
  }
};

export function validInput(input) {
  return input && typeof input === 'object' && !Array.isArray(input) &&
    Object.keys(input).every((key) => Object.hasOwn(polishInputSchema.properties, key)) &&
    polishInputSchema.required.every((key) => Object.hasOwn(input, key)) &&
    typeof input.question === 'string' && typeof input.draft === 'string' &&
    (input.body_only === undefined || typeof input.body_only === 'boolean') &&
    (input.previous_polished_reply === undefined ||
      (input.trigger === 'explicit' && typeof input.previous_polished_reply === 'boolean')) &&
    polishInputSchema.properties.trigger.enum.includes(input.trigger) &&
    (input.rewrite_request === undefined ||
      (input.trigger === 'explicit' && typeof input.rewrite_request === 'string' && !!input.rewrite_request.trim())) &&
    (input.selection === undefined ||
      (input.trigger === 'explicit' && typeof input.selection === 'string' && !!input.selection.trim()));
}

export async function polishReply(input, { signal, timeout = 90_000, available = () => true } = {}) {
  if (!validInput(input)) throw new Error('Invalid polish_reply arguments');
  const { draft, question, trigger, rewrite_request, selection } = input;
  const original = { text: draft };
  try {
    if (signal?.aborted || !draft.trim()) return original;
    const initialMode = readSettings().mode;
    if (initialMode === 'off' || (initialMode === 'manual' && trigger === 'auto') || !available(trigger)) return original;

    const selected = selection !== undefined;
    const start = selected ? draft.indexOf(selection) : 0;
    if (selected && (start === -1 || start !== draft.lastIndexOf(selection))) {
      return { ...original, failed: true, notice: 'The selected passage must appear exactly once in the original draft.' };
    }
    const end = start + (selection ?? draft).length;
    const prompt = JSON.stringify({
      ...(selected ? {} : { question }),
      draft: selection ?? draft,
      ...(rewrite_request === undefined ? {} : { rewrite_request })
    });

    const reply = await withWorkspace((workspace) => editWithCodex(workspace, { signal, timeout }, outputSchema, () => {
      // Recheck the current preferences before the native client receives the draft.
      const { mode, model, effort } = readSettings();
      if (signal?.aborted || !available(trigger) || mode === 'off' || (mode === 'manual' && initialMode !== 'manual')) return;
      return { model, effort, instructions: editorPrompts[trigger === 'explicit' ? 'turbo' : mode], prompt };
    }));

    if (reply === undefined || signal?.aborted) return original;
    if (!selected && !reply.trim()) throw new Error('Codex returned an empty whole-reply edit');
    const text = draft.slice(0, start) + reply + draft.slice(end);
    if (trigger === 'explicit' && text === draft) return { text, notice: 'Codex returned the original draft.' };
    return { text };
  } catch {
    // Report a safe status because the underlying error may contain the editing materials.
    return signal?.aborted ? original : { ...original, failed: true, notice: 'Codex could not complete the rewrite.' };
  }
}
