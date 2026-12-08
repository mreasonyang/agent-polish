# AGY Polish

Use Codex to polish Antigravity replies. The rewrite appears in the same conversation.

## Setup

Install Node.js 22.16 or later, the Antigravity CLI with native plugin support and the Codex CLI. AGY Polish uses the model provider configured in Codex. If you use an OpenAI account, run `codex login` to sign in. [Antigravity CLI guide](https://antigravity.google/docs/cli) · [Codex CLI guide](https://developers.openai.com/codex/cli/)

```sh
npx @kyun.si/agy-polish@latest setup
```

In Windows PowerShell, use `npx.cmd` in place of `npx`.

Setup puts **Manual · polish only when asked** first and selects it for new profiles. In Manual the mode hook defaults to off. Explicit edits such as “说人话” still work. Choosing **Auto · rewrite when useful** or Turbo enables the mode hook for automatic edits. Off also skips explicit rewrites. AGY Polish uses `gpt-6.2-sol` with Extra High reasoning (`xhigh`) by default. In setup, you can also follow your local Codex settings or choose a model and reasoning effort from your provider. Run `setup` again to change your choices, or use `/polish-settings` in Antigravity.

Start a new `agy` chat and try `/polish Rewrite the previous reply in two sentences.` If Antigravity asks for permission, allow the `polish_reply` tool.

Send **「说人话」** or **「别说人话」** on its own to have Codex rewrite the previous reply.

In the Antigravity App (2.34 or newer), select **View text before the rewrite** below the polished reply to expand the original. Asking for another edit uses the displayed rewrite. Asking for only the body or an exact output format omits the disclosure. In a terminal, Auto and Turbo show the original draft before automatic polishing, then display the rewrite if it changes. If you decline the tool request, the original draft is already visible.

For a full reply rewrite, your Codex provider receives the current draft, its question and your editing directions. For a selected passage, it receives just that passage and the relevant directions.

## Maintenance

```sh
npx @kyun.si/agy-polish@latest doctor
npx @kyun.si/agy-polish@latest update
npx @kyun.si/agy-polish@latest uninstall
```

Updates keep your polishing settings. Changes to the polishing logic take effect on the next request. If the installer asks for a one-time restart after changing the MCP entry point, open `/mcp` in the terminal or **Customizations → Installed → MCP Servers** in the app and choose **Restart** for agy-polish. [Antigravity MCP guide](https://antigravity.google/docs/mcp/)

Use `update --hook on` or `update --hook off` to change just the mode hook. Start a new chat after changing it. Uninstall removes the plugin and its polishing settings. The next installation starts in Manual.

[Agent Polish source and documentation](https://github.com/mreasonyang/agent-polish) · [Apache-2.0 License](LICENSE)
