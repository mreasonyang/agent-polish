#!/usr/bin/env node
// Manage the native Antigravity installation of agy-polish.
import * as fs from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { agyExecutable, canonical, compareVersions, interactiveTerminal, LEGACY_BOTH_SETUP, npmChannel, windows } from './installer_common.mjs';
import { systemLanguage, tr } from './installer_locale.mjs';
import { withLock } from './installer_lock.mjs';
import { chooseOption, thinkingLabels, waitForCatalog } from './installer_terminal.mjs';
import { AGY_INSTALL, installAgyBootstrap } from './agy_bootstrap.mjs';
import {
  AgyInstallError, agyProfile, requireAgyCli, installedAgy, validateAgyBundle,
  changeAgyPlugin, installAgyPlugin, loadAgySettings, checkCodexProvider
} from './agy_install.mjs';
import { automaticMode, prepareEagerPolishTool, savedModeHook } from '../plugins/agy-polish/scripts/mode-hook-config.mjs';
import { removeSettings } from '../plugins/agy-polish/scripts/settings.mjs';

const fail = (zh, en) => new AgyInstallError(tr(zh, en));

const agyModeLabels = {
  manual: ['仅手动 · 只在我要求时润色', 'Manual · polish only when asked'],
  normal: ['自动润色 · 有必要才改写', 'Auto · rewrite when useful'],
  turbo: ['Turbo · 每次都请 Codex 改写', 'Turbo · ask Codex to rewrite every time'],
  off: ['关闭润色', 'Off · turn off polishing']
};
const agyDataNotice = [
  '选择按需改写或 Turbo 后，本轮问题和 Antigravity 草稿会发给 Codex 当前配置的模型提供商。',
  'Both Auto and Turbo send the current question and Antigravity draft to the model provider configured in Codex.'
];
const agyPackage = '@kyun.si/agy-polish';
const root = fileURLToPath(new URL('../', import.meta.url));
const channel = npmChannel(root, agyPackage, 'plugins/agy-polish/plugin.json');
const agySetupCommand = `${windows ? 'npx.cmd' : 'npx'} ${agyPackage}@${channel} setup`;

function changedMcpBootstrap(installed, incoming) {
  try {
    return ['mcp-server.mjs', 'native-installation.mjs', 'directory-lock.mjs'].some(file =>
      !fs.readFileSync(join(installed, 'scripts', file)).equals(fs.readFileSync(join(incoming, 'scripts', file))));
  } catch {
    return true;
  }
}

function agyEffortLabel(effort, lang) {
  const labels = { ...thinkingLabels, minimal: ['最低', 'Minimal'], max: ['最高', 'Maximum'] };
  return Object.hasOwn(labels, effort) ? tr(...labels[effort], lang) : effort;
}

async function chooseAgyModel(settings, { model, effort }, { signedIn }, lang) {
  const t = (zh, en) => tr(zh, en, lang);
  const { DEFAULT_MODEL, DEFAULT_EFFORT, FOLLOW_CODEX } = settings;
  const usingRecommended = model === DEFAULT_MODEL && effort === DEFAULT_EFFORT;
  const followingCodex = model === null && effort === null;
  const initialChoice = usingRecommended ? 'recommended' : followingCodex ? 'follow' : 'keep';
  const choices = [
    { id: 'recommended', name: DEFAULT_MODEL + ' · ' + agyEffortLabel(DEFAULT_EFFORT, lang) + t('（默认）', ' (default)') },
    { id: 'follow', name: t('跟随本机 Codex 配置', 'Follow local Codex configuration') }
  ];
  if (initialChoice === 'keep') {
    const saved = (model ?? t('Codex 默认', 'Codex default')) + (effort ? ' · ' + agyEffortLabel(effort, lang) : '');
    choices.push({ id: 'keep', name: t('保留当前设置', 'Keep current settings') + ' · ' + saved });
  }
  choices.push({ id: 'lookup', name: signedIn
    ? t('选择账号可用模型和思考等级…', 'Choose a model and reasoning effort from my account…')
    : t('从 Codex 模型列表选择模型和思考等级…', 'Choose a model and reasoning effort from the Codex model list…') });
  const unavailable = signedIn
    ? t('没能读取账号模型。', 'Could not read the account model list.')
    : t('没能读取 Codex 模型列表。', 'Could not read the Codex model list.');
  while (true) {
    const choice = await chooseOption(t('选择改写用的 Codex 模型', 'Choose the Codex model for rewrites'),
      choices, lang, process.stdin, process.stdout, initialChoice);
    if (!choice) return null;
    if (choice === initialChoice) return {};
    if (choice === 'recommended') return { model: null, effort: null };
    if (choice === 'follow') return { model: FOLLOW_CODEX, effort: FOLLOW_CODEX };
    let models;
    const controller = new AbortController();
    try {
      const loading = signedIn
        ? t('正在读取 Codex 账号的可用模型…（Esc 取消）', 'Looking up models available to your Codex account… (Esc to cancel)')
        : t('正在读取 Codex 模型列表…（Esc 取消）', 'Reading the Codex model list… (Esc to cancel)');
      models = await waitForCatalog(() => settings.listModels({ signal: controller.signal }), loading,
        process.stdin, process.stdout, controller.signal);
      if (models === null) return null;
    } catch {
      console.log(unavailable);
      continue;
    } finally {
      controller.abort();
    }
    if (!models.length) {
      console.log(signedIn ? unavailable
        : t('Codex 模型列表中没有可选模型。', 'The Codex model list has no models to choose from.'));
      continue;
    }
    const defaultLabel = signedIn ? t('（账号默认）', ' (account default)') : t('（Codex 默认）', ' (Codex default)');
    const rows = models.map(item => ({
      id: item.id,
      name: (models.some(other => other.id !== item.id && other.name === item.name) ? item.name + ' (' + item.id + ')' : item.name) +
        (item.isDefault ? defaultLabel : '')
    }));
    const initialModel = models.find(item => item.id === model) ?? models.find(item => item.isDefault);
    const id = await chooseOption(t('用哪个模型改写？', 'Which model should rewrite your replies?'), rows,
      lang, process.stdin, process.stdout, initialModel?.id);
    if (!id) return null;
    const selected = models.find(item => item.id === id);
    if (!selected.efforts.length) return { model: id, effort: id === DEFAULT_MODEL ? FOLLOW_CODEX : null };
    const efforts = selected.efforts.map(id => ({
      id,
      name: agyEffortLabel(id, lang) + (id === selected.defaultEffort ? t('（模型默认）', ' (model default)') : '')
    }));
    const savedEffort = id === model && selected.efforts.includes(effort) ? effort : null;
    const recommendedEffort = id === DEFAULT_MODEL && selected.efforts.includes(DEFAULT_EFFORT) ? DEFAULT_EFFORT : null;
    const initial = savedEffort ?? recommendedEffort ?? selected.defaultEffort;
    const level = await chooseOption(t('Codex 思考等级', 'Codex reasoning effort'), efforts,
      lang, process.stdin, process.stdout, initial);
    return level ? { model: id, effort: level } : null;
  }
}

async function prepareAgySetup(interactive, lang) {
  const { settings, current } = await loadAgySettings({ includeModeConfigured: true });
  const t = (zh, en) => tr(zh, en, lang);
  const patch = {};
  let mode = current.mode;
  if (interactive) {
    console.log(t(...agyDataNotice));
    const selectedLabel = current.modeConfigured ? t('（当前）', ' (current)') : t('（默认）', ' (default)');
    const modes = Object.entries(agyModeLabels).map(([id, label]) => ({
      id, name: t(...label) + (id === current.mode ? selectedLabel : '')
    }));
    mode = await chooseOption(t('在 Antigravity 中如何润色？', 'How should Antigravity replies be polished?'),
      modes, lang, process.stdin, process.stdout, current.mode);
    if (!mode) return null;
    if (mode !== current.mode) patch.mode = mode;
  }
  let provider;
  if (mode !== 'off' && interactive) {
    provider = await checkCodexProvider(lang);
    if (provider.ready || provider.canListModels) {
      const model = await chooseAgyModel(settings, current, provider, lang);
      if (!model) return null;
      Object.assign(patch, model);
    }
  }
  return { settings, patch, mode, provider };
}

async function doctorAgy(lang) {
  const t = (zh, en) => tr(zh, en, lang);
  const entry = installedAgy();
  // Native registration reports the installed files, which a running MCP server may not have reloaded.
  const legacyDefaults = entry && compareVersions(entry.version, '0.0.4-beta.6',
    () => fail('没法确定 agy-polish 的版本。', "Couldn't determine the agy-polish version.")) < 0;
  const { current: { mode, model, effort } } = await loadAgySettings({ legacyDefaults });
  console.log(t('Antigravity 润色模式：', 'Antigravity polishing mode: ') + t(...agyModeLabels[mode]));
  if (entry) {
    console.log(t('agy-polish 已安装，磁盘版本 ', 'agy-polish is installed on disk, version ') + entry.version +
      (entry.enabled ? '' : t('（已停用）', ' (disabled)')));
    const hook = savedModeHook(entry.path);
    if (hook !== undefined) console.log(hook
      ? t('agy-polish-mode hook 已启用。', 'The agy-polish-mode hook is on.')
      : t('agy-polish-mode hook 已关闭。', 'The agy-polish-mode hook is off.'));
  } else {
    console.log(t('agy-polish 未安装。运行 ', 'agy-polish is not installed. Run ') + agySetupCommand);
  }
  if (mode === 'off') return entry ? 0 : 1;
  console.log(t('Codex 模型：', 'Codex model: ') + (model ?? t('Codex 默认', 'Codex default')) +
    (effort ? ' · ' + agyEffortLabel(effort, lang) : ''));
  if (!entry?.enabled) return entry ? 0 : 1;
  const provider = await checkCodexProvider(lang);
  console.log(provider.message);
  return entry && provider.ready ? 0 : 1;
}

async function runAgyHost(action, plan, installDependency, lang, hook) {
  if (action === 'doctor') return doctorAgy(lang);
  const t = (zh, en) => tr(zh, en, lang);
  const settingsHelp = t('可在 Antigravity 对话中输入 /polish-settings 调整模式、模型和思考等级。',
    'Use /polish-settings in Antigravity to change the mode, model, or reasoning effort.');
  const off = t('Antigravity 回复润色已关闭。', 'Antigravity reply polishing is off.');
  const save = async operation => {
    if (!plan || !Object.keys(plan.patch).length) return operation?.();
    try { return await plan.settings.writeSettings(plan.patch, { operation }); }
    catch (error) {
      if (error instanceof AgyInstallError) throw error;
      throw fail('无法保存 agy-polish 设置。请检查设置目录的写入权限。', 'Could not save agy-polish settings. Check write access to the settings directory.');
    }
  };

  const agy = agyExecutable();
  if (!agy && plan?.mode === 'off' && !installDependency) {
    await save();
    console.log(off);
    return 0;
  }
  if (installDependency) {
    if (!agy) console.log(t('正在从 Google 下载并安装 agy…', 'Downloading and installing agy from Google…'));
    await installAgyBootstrap(fail);
  }
  if (!agyExecutable() && action === 'setup') {
    throw fail(`没找到 agy。运行 ${agySetupCommand} --install-agy 安装。\n  ${AGY_INSTALL}`,
      `Couldn't find agy. Run ${agySetupCommand} --install-agy to install it.\n  ${AGY_INSTALL}`);
  }
  requireAgyCli();
  const profile = canonical(agyProfile());
  fs.mkdirSync(profile, { recursive: true, mode: 0o700 });
  const installed = await withLock(profile, async () => {
    const before = installedAgy();
    const pluginRoot = before?.path ?? join(agyProfile(), 'plugins', 'agy-polish');
    const mcpError = () => fail('无法写入 Antigravity 的 MCP 设置，请检查 mcp_config.json。',
      'Could not update Antigravity MCP settings. Check mcp_config.json.');
    async function changeWithMcp(enabled, operation) {
      let undo;
      // Complete the config write before native AgY replaces or removes the plugin.
      try { undo = prepareEagerPolishTool(pluginRoot, enabled)?.(); }
      catch { throw mcpError(); }
      try { return await operation(); }
      catch (error) {
        try { undo?.(); }
        catch { throw mcpError(); }
        throw error;
      }
    }
    if (action === 'uninstall') {
      await changeWithMcp(false, () => {
        if (before) changeAgyPlugin('uninstall');
        if (installedAgy()) throw fail('agy 仍显示插件已安装，请再试一次卸载。', 'agy still lists the plugin as installed. Run uninstall again.');
      });
      try { await removeSettings(); }
      catch {
        throw fail('插件已移除，但无法删除 agy-polish 设置。请检查设置目录的权限后重试。',
          'The plugin was removed, but its settings could not be deleted. Check the settings directory permissions and run uninstall again.');
      }
      console.log(t('agy-polish 已卸载，润色设置已删除。', 'agy-polish and its polishing settings were removed.'));
      return null;
    }
    if (action === 'update' && !before) {
      console.log(t('agy-polish 未安装。要加装，运行 ', 'agy-polish is not installed. To add it, run ') + agySetupCommand);
      return null;
    }
    const { path, version } = validateAgyBundle();
    if (before && compareVersions(version, before.version,
      () => fail('没法确定 agy-polish 的版本。', "Couldn't determine the agy-polish version.")) < 0) {
      throw fail('这个包比已安装的 agy-polish 旧。请使用更新的安装包。',
        'This package is older than the installed agy-polish. Use a newer package.');
    }
    const previousHook = hook === undefined && before && !plan?.patch.mode ? savedModeHook(before.path) : undefined;
    const needsMcpRestart = before?.enabled && changedMcpBootstrap(before.path, path);
    const auto = hook !== 'off' && (hook === 'on' || previousHook !== false) &&
      automaticMode(plan?.mode ?? (await loadAgySettings()).current.mode);
    const hookEnabled = hook === undefined
      ? previousHook ?? auto
      : hook === 'on';
    const entry = await save(() => changeWithMcp(hookEnabled && auto, () => {
      installAgyPlugin(path, hookEnabled);
      let verified = installedAgy();
      if (before?.enabled === false && verified?.enabled === true) {
        changeAgyPlugin('disable');
        verified = installedAgy();
      }
      if (!verified || verified.version !== version || (before && verified.enabled !== before.enabled)) {
        throw fail('agy 没有确认插件版本和启用状态，请在 Antigravity 中检查。',
          'agy did not confirm the plugin version and enabled state. Check the installation in Antigravity.');
      }
      return verified;
    }));
    console.log(action === 'update'
      ? t('agy-polish 已更新到 ', 'Updated agy-polish to ') + version
      : t('agy-polish 已安装，版本 ', 'agy-polish is installed, version ') + version);
    if (!entry.enabled) console.log(t('插件目前仍是停用状态，可在 Antigravity 的插件设置中启用。',
      'The plugin is still disabled. You can enable it in Antigravity plugin settings.'));
    if (needsMcpRestart) {
      console.log(t(
        '这次升级更新了 MCP 入口。已打开的 Antigravity 会话需重启 agy-polish MCP 服务一次。终端打开 /mcp，桌面打开「自定义 → 已安装 → MCP Servers」，选择 agy-polish 的 Restart。',
        'For this upgrade, restart the agy-polish MCP server once in open sessions. Open /mcp in the terminal or Customizations → Installed → MCP Servers in the app, then select Restart for agy-polish.'));
    } else if (action === 'update' && entry.enabled) {
      console.log(t(
        '若升级前打开的会话仍无法加载 agy-polish 或仍显示旧工具，请在终端打开 /mcp，或在桌面打开「自定义 → 已安装 → MCP Servers」，选择 agy-polish 的 Restart。',
        'If a session opened before an upgrade still cannot load agy-polish or shows old tools, open /mcp in the terminal or Customizations → Installed → MCP Servers in the app and select Restart for agy-polish.'));
    }
    return entry;
  });
  if (!plan) return 0;
  if (plan.mode === 'off') console.log(installed?.enabled ? off + ' ' + settingsHelp : off);
  else if (installed?.enabled) {
    const provider = plan.provider ?? await checkCodexProvider(lang);
    if (!provider.ready) console.log(provider.message);
    const start = provider.ready
      ? t('在 Antigravity 中新开对话。', 'Start a new chat in Antigravity.')
      : t('处理上面的 Codex 问题后，在 Antigravity 中新开对话。', 'After resolving the Codex issue above, start a new chat in Antigravity.');
    let use = t('输入 /polish，或像平常一样提问。', 'Use /polish or ask a question as usual.');
    if (plan.mode === 'manual') use = t('手动润色无需 hook。输入 /polish，或提问时加一句「请润色」。',
      'Manual polishing works without a hook. Use /polish or ask for polishing in your question.');
    else if (savedModeHook(installed.path) === false) use = t('模式 hook 已关闭。可直接输入 /polish，或用 update --hook on 开启自动润色。',
      'The mode hook is off. Use /polish for a single edit, or run update --hook on for automatic edits.');
    console.log(start + ' ' + use);
    console.log(t('看到 MCP 授权提示时，只授权 agy-polish 的 polish_reply 工具。',
      'If Antigravity prompts for MCP approval, approve only the agy-polish tool polish_reply.'));
    console.log(settingsHelp);
  }
  return 0;
}

function usage(lang) {
  return tr(
    '用法：agy-polish [setup|update|doctor|uninstall] [--install-agy] [--hook on|off]\nsetup（默认命令）安装 Antigravity 插件，可选择润色模式、Codex 模型和思考等级。\n--install-agy 可在 setup 或 update 中安装 Google 的 Antigravity CLI。\n--hook on|off 可在 setup 或 update 中单独开关本插件的 hook。\n-h, --help 显示帮助。',
    'Usage: agy-polish [setup|update|doctor|uninstall] [--install-agy] [--hook on|off]\nsetup (default) installs the Antigravity plugin and lets you choose the polishing mode, Codex model and reasoning effort.\n--install-agy can install Google’s Antigravity CLI during setup or update.\n--hook on|off enables or disables this plugin’s mode hook during setup or update.\n-h, --help shows this help.',
    lang
  );
}

export async function main(args = process.argv.slice(2)) {
  const lang = systemLanguage();
  if (args.includes('-h') || args.includes('--help')) {
    console.log(usage(lang));
    return 0;
  }
  let action, installDependency, hook;
  try {
    const { values, positionals } = parseArgs({
      args, allowPositionals: true,
      options: { 'install-agy': { type: 'boolean' }, advanced: { type: 'boolean' }, hook: { type: 'string' } }
    });
    action = positionals[0] ?? 'setup';
    installDependency = values['install-agy'] ?? false;
    hook = values.hook;
    if (positionals.length > 1 || !['setup', 'update', 'doctor', 'uninstall'].includes(action) ||
        (hook !== undefined && (!['on', 'off'].includes(hook) || !['setup', 'update'].includes(action))) ||
        (values.advanced && action !== 'setup') || (installDependency && !['setup', 'update'].includes(action))) {
      throw new Error('invalid installer arguments');
    }
  } catch {
    console.error(usage(lang));
    return 2;
  }
  try {
    const plan = action === 'setup' ? await prepareAgySetup(interactiveTerminal(), lang) : undefined;
    if (plan === null) {
      const legacy = process.env[LEGACY_BOTH_SETUP];
      if (legacy === 'codex-complete') console.log(tr('Codex 配置已完成。Antigravity 配置已取消。',
        'Codex setup is complete. Antigravity setup was cancelled.', lang));
      if (legacy === 'codex-failed') console.log(tr('Antigravity 配置已取消。', 'Antigravity setup was cancelled.', lang));
      return 0;
    }
    return await runAgyHost(action, plan, installDependency, lang, hook);
  } catch (error) {
    console.error(error instanceof AgyInstallError ? error.message :
      tr('没法核对安装文件或环境。请检查文件权限和发行包后再试。',
        "Couldn't verify the installation files or environment. Check the package and file permissions, then try again.", lang));
    return 1;
  }
}

if (process.argv[1] && fs.existsSync(process.argv[1]) &&
    fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}
