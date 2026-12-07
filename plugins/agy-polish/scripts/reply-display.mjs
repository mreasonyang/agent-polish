const chinese = '查看改写前的原文';
const english = 'View text before the rewrite';
const disclosure = label => '\n\n<details><summary>' + label + '</summary>\n\n';
const close = '\n\n</details>';

export function visibleReply(text) {
  const reply = text.trimEnd();
  if (!reply.endsWith(close)) return text;
  const start = Math.max(reply.lastIndexOf(disclosure(chinese)), reply.lastIndexOf(disclosure(english)));
  return start < 0 ? text : reply.slice(0, start);
}

function openFence(markdown) {
  let open;
  for (const [, mark, info] of markdown.matchAll(/^ {0,3}(`{3,}|~{3,})([^\r\n]*)/gm)) {
    if (open) {
      if (mark[0] === open[0] && mark.length >= open.length && !info.trim()) open = undefined;
    } else if (mark[0] === '~' || !info.includes('`')) {
      open = mark;
    }
  }
  return open;
}

export function withOriginal(text, { draft, question, rewrite_request }) {
  const label = /\p{Script=Han}/u.test(rewrite_request ?? (question || draft)) ? chinese : english;
  // Render ordinary Markdown. Show literal source if its own HTML could
  // interfere with the outer disclosure in the desktop renderer.
  const original = /<(?:[!?]|\/?[a-z])/i.test(draft) || openFence(draft)
    ? '<pre><code>' + draft.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;') + '</code></pre>'
    : draft;
  const fence = openFence(text);
  return text + (fence ? '\n' + fence : '') + disclosure(label) + original + close;
}
