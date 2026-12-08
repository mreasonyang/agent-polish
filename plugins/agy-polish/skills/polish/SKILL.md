---
name: polish
description: Explicitly polish an Antigravity reply with Codex. Use /polish or when explicitly asked to polish this or a previous reply, with optional editing instructions or a selected passage. 润色这条或上一条回复，可指定改法或只选一段。单独发送「说人话」时，把上一条回复改成大白话。单独发送「别说人话」也调用 Codex 改写上一条。
---

Respect the plugin rule about sharing, cancellation, and exact-format responses. For an explicit request, use the mode message from this user turn if present. The hook is off by default. When there is no current-turn message, run `node "<absolute path to this skill>/../../scripts/settings.mjs" show` locally and read its `mode` field. This check takes no conversation text and makes no model request. Use it only for an explicit edit. Never infer the mode from an earlier turn.

In Off mode, or if the current mode is unavailable, never invoke Codex or the `polish_reply` MCP tool. For a polish-only request, copy just the supplied source text or the complete referenced reply verbatim. Preserve leading and trailing whitespace, line breaks, Markdown, and code. Do not apply any editing directions yourself or add an introduction, status message, or wrapping. For `/polish` with a new question or task, answer normally and send that answer directly. If no text or reply can be identified for a polish-only request, ask which one the user means.

In any other mode, use the agy-polish `polish_reply` MCP tool with `trigger: "explicit"` once.

With a new question, answer it fully and use your complete unsent final reply as `draft`. If the user asks to polish a previous reply or just enters `/polish`, use the referenced reply in full as `draft` and supply its original question when available. Set `previous_polished_reply` to true only when that reply came from `polish_reply` and includes the tool's appended original-text disclosure. The tool then edits its visible body. If the user gives text to polish, copy it exactly as `draft` and omit `previous_polished_reply`. Do not guess a missing reply or question. Use an empty `question` if the draft is available but its original question is missing. Ask which reply or passage only when you cannot resolve the reference.

Put additional edit directions in `rewrite_request`. For a standalone “说人话” or “别说人话”, pass the previous assistant reply unchanged as `draft` and the user's exact request as `rewrite_request`. For a selected passage, supply its exact text as `selection` and keep the whole reply in `draft`; the tool returns the entire reply with only that passage replaced. If the selection occurs more than once, use enough surrounding text to identify the intended passage without editing neighboring text, or ask the user to identify it. Do not automatically enrich any of these fields with chat history.

Deliver the tool result using the plugin's reply polishing rule. Run polishing at most once on this turn.
