/**
 * IPC 处理器注册总入口（渲染进程 → 主进程）
 * 按领域拆分为子注册器；本文件仅负责编排。
 */
import { registerProjectIpc } from './project.js';
import { registerSessionIpc } from './session.js';
import { registerCommandIpc } from './command.js';
import { registerToolIpc } from './tool.js';
import { registerRendererIpc } from './renderer.js';
import { registerShellIpc } from './shell.js';
import { registerSubagentIpc } from './subagent.js';
import { registerHarnessIpc } from './harness.js';
import { registerSnippetsIpc } from './snippets.js';
import { registerSettingsIpc } from './settings.js';
import { registerSharedSettingsIpc } from './shared-settings.js';
import { registerFeishuIpc } from './feishu.js';
import { registerPluginIpc } from './plugin.js';
import { registerWebServerIpc } from './webserver.js';
import { registerLogIpc } from './logs.js';
import { registerThemeIpc } from './theme.js';
import { registerWindowGroupsIpc, onSwitchShareResult } from './window-groups.js';
import { registerUsageIpc } from './usage.js';
import { registerPromptTemplateIpc } from './prompt-template.js';
import { registerCukoIpc } from './cuko.js';
import { registerCukoGptIpc } from './cuko-gpt.js';

import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { ipcMain } = require('electron');

function registerIpcHandlers(): void {
  // 窗口组切换：AI 页面分享回执
  ipcMain.on('cuckoo-switch-share-result', onSwitchShareResult);
  registerProjectIpc();
  registerSessionIpc();
  registerCommandIpc();
  registerToolIpc();
  registerRendererIpc();
  registerShellIpc();
  registerSubagentIpc();
  registerHarnessIpc();
  registerSnippetsIpc();
  registerSettingsIpc();
  registerSharedSettingsIpc();
  registerFeishuIpc();
  registerPluginIpc();
  registerWebServerIpc();
  registerLogIpc();
  registerThemeIpc();
  registerWindowGroupsIpc();
  registerUsageIpc();
  registerPromptTemplateIpc();
  registerCukoIpc();
  // [261226-cuko-gpt-embedded] 内置 ChatGPT Cuko API Provider
  registerCukoGptIpc();
}

export { registerIpcHandlers };
