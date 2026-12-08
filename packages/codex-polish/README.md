# Codex Polish

Use Gemini to polish Codex replies. The rewrite appears in the same conversation.

## Setup

Install Node.js 22.16 or later and the Codex CLI with plugin support. Gemini rewrites use the Antigravity CLI (`agy`) and your Antigravity sign-in. The setup wizard can help install `agy`. [Codex CLI guide](https://developers.openai.com/codex/cli/)

```sh
npx @kyun.si/codex-polish@latest setup
```

In Windows PowerShell, use `npx.cmd` in place of `npx`.

Setup puts **Manual · polish only when asked** first and selects it for new profiles. Press Enter to keep Manual and leave the plugin’s hook off, or select **Auto · rewrite when useful**, Turbo, or Off. When polishing is on, setup also lets you choose a Gemini model and thinking level. Choosing Auto or Turbo registers the hook. For automatic polishing, enable and trust `UserPromptSubmit` in Codex’s `/hooks` menu, then start a new chat. To register or remove the hook separately, use `update --hook on` or `update --hook off`. To try a manual edit, ask Codex to polish its last reply. To change these settings later, run `setup` again or say **“Set up Codex Polish”** in chat.

Gemini receives the draft and its question for a full reply rewrite. A trusted hook can include recent exchanges from the same chat. If you enable the optional OpenAI Decisions check in Auto mode, OpenAI evaluates the draft before Gemini rewrites it.

## Maintenance

```sh
npx @kyun.si/codex-polish@latest doctor
npx @kyun.si/codex-polish@latest update
npx @kyun.si/codex-polish@latest uninstall
```

`update` keeps your Codex Polish settings. `uninstall` removes them, including any custom prompt and OpenAI API key saved by the plugin.

[Agent Polish source and documentation](https://github.com/mreasonyang/agent-polish) · [Apache-2.0 License](LICENSE)
