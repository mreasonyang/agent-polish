import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
let parser;
function markdown() {
  return parser ??= require('../vendor/markdown-it-15.0.3.cjs')({ html: true });
}

const chinese = '查看改写前的原文';
const english = 'View text before the rewrite';
const close = '\n\n</details>';

export function visibleReply(text, previousPolishedReply = false) {
  const reply = text.trimEnd();
  if (!reply.endsWith(close)) return text;
  const start = reply.lastIndexOf('\n\n<details');
  if (start < 0) return text;
  const header = /^\n\n<details(?: data-agy-polish="(original|closed-fence)")?><summary>([^<\n]*)<\/summary>\n\n/.exec(reply.slice(start));
  if (!header || ![chinese, english].includes(header[2])) return text;
  // Beta.16 did not mark its disclosure. Only a call referencing a prior tool
  // result can distinguish that format from the user's own identically titled section.
  if (!header[1] && !previousPolishedReply) return text;
  const body = reply.slice(0, start);
  return header[1] === 'closed-fence' ? body.replace(/\n(?:`{3,}|~{3,})$/, '') : body;
}

function openFence(text) {
  if (!text.includes('```') && !text.includes('~~~')) return;
  // A list or blockquote may end its own fence implicitly. Test the actual
  // block that would receive the unindented disclosure, including HTML contexts.
  const last = markdown().parse(text + '\n\n<details>', {}).at(-1);
  if (last?.type === 'fence') return last.markup;
}

function originalMarkup(draft, body) {
  if (/<(?:[!?]|\/?[a-z])/i.test(draft) || openFence(draft)) {
    return '<pre><code>' + draft.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;') + '</code></pre>';
  }
  if (!draft.includes('[') || !body.includes('[') || (!draft.includes(']:') && !body.includes(']:'))) return draft;

  const md = markdown();
  const bodyEnv = {}, draftEnv = {};
  const bodyHtml = md.render(body, bodyEnv);
  const draftHtml = md.render(draft, draftEnv);
  // In a single Markdown document the first definition wins. Render only the
  // folded draft independently when sharing definitions would change either side.
  const combined = { references: { ...draftEnv.references, ...bodyEnv.references } };
  if ((bodyEnv.references && md.render(draft, combined) !== draftHtml) ||
      (draftEnv.references && md.render(body, combined) !== bodyHtml)) {
    // Keep the entire fragment in a single HTML block, even when fenced code
    // contains blank lines or literal reference definitions.
    return '<div>' + draftHtml.trimEnd().replaceAll('\n', '&#10;') + '</div>';
  }
  return draft;
}

export function withOriginal(text, { draft, question, rewrite_request }) {
  const label = /\p{Script=Han}/u.test(rewrite_request ?? (question || draft)) ? chinese : english;
  const fence = openFence(text);
  const marker = fence ? 'closed-fence' : 'original';
  return text + (fence ? '\n' + fence : '') + '\n\n<details data-agy-polish="' + marker +
    '"><summary>' + label + '</summary>\n\n' + originalMarkup(draft, text) + close;
}
