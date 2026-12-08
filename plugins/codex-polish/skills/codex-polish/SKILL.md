---
name: codex-polish
description: Use Gemini when the user asks to polish, rewrite, or put an answer in plain English (“speak plainly”). 用户要求“说人话”“重写”“润色”答复时使用。Also retrieves the original draft of a polished answer locally.
---

# 用 Gemini 改写回复

用户主动要求润色时，用 `--trigger explicit` 按[回复润色流程](WORKFLOW.md)直接交给 Gemini 用 Turbo 改写，排版时沿用同一触发方式。单独发“说人话”“重写”“润色”或对应的英文口令，默认改刚收到的上一条答复；和新问题一起发时，改本轮即将给出的答案。把用户的这句要求作为本次编辑要求交给 Gemini。最终消息原样交付排版结果，用户指定的严格格式或只看正文要求优先。用户只想了解功能时直接回答，想改润色设置或保存提示词时使用设置技能。

Codex 提供 `functions.exec` 和终端工具时，在当前 agent 的一次代码调用中运行下列已安装的宿主步骤。把 `skill` 和 `cwd` 替换成本技能及本轮工作目录的绝对路径，Windows 把 `windows` 设为 `true`。单独收到「说人话」时可直接运行此例，本地读取器会检查模式、定位上一条回复并准备材料。将返回的 Markdown 原样发送。执行期间保持同一调用，若工具让出则等待它完成。

```js
const skill = "<本技能的绝对路径>", cwd = "<本轮工作目录>", windows = false;
const src = await tools.exec_command({workdir: skill + "/references", login: false,
  cmd: windows ? "Get-Content -Raw -Encoding utf8 -LiteralPath terminal-host.js" : "cat terminal-host.js", max_output_tokens: 8000});
if (src.exit_code !== 0) throw Error("terminal_steps_unavailable");
const run = (0, eval)(src.output);
const result = await run(tools, skill + "/scripts", cwd, {trigger:"explicit", turns_back:1, rewrite_request:"说人话", display_language:"zh"}, windows);
text(result.markdown ?? result);
```

上面的代码只加载本技能随包安装的固定文件。实际编辑要求和语言跟随用户。其他原稿、选段、严格格式及失败处理见[回复润色流程](WORKFLOW.md)。若已知 hook 关闭或未受信任，第一次调用即可附上 `fallback:{question,draft}` 填入同一聊天里可核实的原文。读取器优先使用索引。先前调用返回 `previous_reply_unavailable` 且 `submission=not_sent` 时，也可这样补入原文。整个调用直接使用本地读取器，无需先单独运行 `previous_reply.mjs`、`acp_payload.mjs` 或打印协议输出。

“查看原稿”“查看原文”“查看改写前的原文”或 “show the original draft/text” 是本地查看请求。沿用上面的调用，将输入替换为 `{show_original:true, turns_back:1}`，只把取回的原文逐字发送一次。没有索引时，优先从当前聊天中该改稿自带的原文对照取回。这个操作无需启动 agy。\n
