# 需求索引

> 本文件由 scripts/build-docs-index.mjs 自动生成，请勿手改。
> 新增/更新需求后运行：npm run docs:index

| ID | 类型 | 标题 | 状态 | 分支 | 更新 |
|---|---|---|---|---|---|
| 001 | feature | [窗口地址栏](./001-address-bar.md) | done | feat/address-bar | 2026-09-21 |
| 002 | fix | [AI 回复中断的检测与自动重试](./002-interrupt-retry.md) | done | — | 2026-09-21 |
| 003 | feature | [工具调用执行遮罩](./003-tool-execution-mask.md) | done | feat/003-tool-execution-mask | 2026-09-21 |
| 004 | fix | [看门狗改为 SSE 流静默检测](./004-watchdog-stream-idle.md) | done | fix/004-watchdog-criteria | 2026-09-25 |
| 005 | refactor | [压缩改用「清 IDB + 刷新」获取完整历史](./005-compact-idb-refresh.md) | done | refactor/005-compact-idb-refresh | 2026-09-25 |
| 006 | refactor | [hook 性能优化（消除高频写入与 O(n²)）](./006-hook-perf.md) | done | refactor/006-hook-perf | 2026-09-25 |
| 007 | feature | [工具执行遮罩加「停止」按钮（取消回传）](./007-tool-mask-cancel.md) | done | feat/007-tool-mask-cancel | 2026-09-25 |
| 008 | feature | [启动时恢复最后活跃的窗口](./008-restore-last-window.md) | done | feat/008-restore-last-window | 2026-09-25 |
| 010 | refactor | [换行符处理对齐 dsh（LF 归一化）](./010-eol-normalize.md) | done | refactor/010-eol-normalize | 2026-09-25 |
| 011 | feat | [工具失败日志（仅开发版，长期保留）](./011-tool-error-log.md) | done | feat/011-tool-error-log | 2026-09-25 |
| 012 | feat | [Skill 支持（对齐 Claude Code，纯文件驱动）](./012-skills.md) | done | feat/012-skills | 2026-09-25 |
| 013 | feat | [窗口默认打开（多选）+ 记录大小位置](./013-window-auto-open.md) | done | feat/013-window-auto-open | 2026-09-25 |
| 014 | feat | [地址栏下方显示当前对话 token 量](./014-shell-token-bar.md) | done | feat/014-shell-token-bar | 2026-09-26 |
| 015 | feat | [token 按会话缓存 + 去掉高频轮询（改主进程推送）](./015-token-cache-no-poll.md) | done | feat/015-token-cache-no-poll | 2026-09-26 |
| 016 | feat | [子代理（Subagents，对齐 Claude Code）](./016-subagents.md) | done | feat/016-subagents | 2026-09-26 |
| 017 | feat | [快捷提示词（Snippets）——「提示词」页](./017-snippets.md) | in_progress | feat/017-snippets | 2026-09-29 |
| 018 | feature | [纯净对话模式（Harness 模式，类 Codex 体验）](./018-harness-mode.md) | doing | feat/017-harness-mode | 2026-10-02 |
| 019 | feature | [飞书同步（手机收发对话）](./019-feishu-sync.md) | doing | feat/019-feishu-sync | 2026-09-30 |
| 020 | feature | [插件市场（GitHub topic 自动发现与安装）](./020-plugin-market.md) | review | feat/020-plugin-market | 2026-10-02 |
| 021 | feature | [窗口组（多账号限流轮换）](./021-window-groups.md) | done | feat/021-window-groups | 2026-10-05 |
| 022 | feature | [DSH 插件兼容（Cuckoo 里安装/运行 DSH 插件）](./022-dsh-plugin-compat.md) | in_progress | feat/022-dsh-compat-c7 | 2026-10-26 |
| 023 | fix | [ChatGPT 初始化填入失败 + 工具结果发送失败（含上下文耗尽自动续接）](./023-chatgpt-input-send.md) | done | fix/023-chatgpt-input-send | 2026-10-13 |
| 023 | feature | [壳页面 React 化（shell UI 迁移）](./023-shell-react.md) | in_progress | feat/shell-react | 2026-10-09 |
| 024 | fix | [窗口组转移复用 IDB 重写 + 上下文耗尽续接补发工具结果](./024-switch-idb-context-resume.md) | done | fix/024-switch-idb-context-resume | 2026-10-14 |
| 025 | fix | [危险命令检测增强（前缀/通配符/长选项）](./025-dangerous-cmd-bypass.md) | review | fix/022-dangerous-cmd-bypass | 2026-10-14 |
| 026 | fix | [edit 编辑混合换行符文件时保留未编辑区域](./026-edit-preserve-eol.md) | done | fix/023-edit-preserve-eol | 2026-10-15 |
| 027 | feature | [用户记忆系统](./027-memories.md) | review | feat/024-memories | 2026-10-15 |
| 028 | feature | [用户记忆功能默认关闭 + 开关](./028-memories-default-off.md) | review | feat/028-memories-default-off | 2026-10-15 |
| 261031-x7k9p2 | feature | [AI 用量统计图表（发送/回复/Token 趋势）](./261031-x7k9p2-ai-usage-stats.md) | doing | feat/261031-x7k9p2-ai-usage-stats | 2026-10-31 |
| 261101-lzrtxr | refactor | [工具描述收归 apiMetas（消除三处重复）](./261101-lzrtxr-tool-api-consolidate.md) | review | feat/261101-lzrtxr-tool-api-consolidate | 2026-11-01 |
| 261101-ym9l98 | feature | [工具结果回传文案拟人化（含跨窗口通用存储与 read 首行模板）](./261101-ym9l98-js-result-phrases.md) | review | feat/261101-ym9l98-js-result-phrases | 2026-11-01 |
| 261105-geaofb | feature | [DeepSeek 发送提示词改为模拟真实粘贴（B 方案，最小化剪贴板占用）](./261105-geaofb-deepseek-clipboard-paste.md) | review | feat/261105-geaofb-deepseek-clipboard-paste | 2026-11-05 |
| 261105-uaovrd | fix | [UA 与客户端提示（sec-ch-ua）不一致修正（改走 CDP override）](./261105-uaovrd-ua-client-hints.md) | review | feat/261105-geaofb-deepseek-clipboard-paste | 2026-11-05 |
| 261105-uw877b | feature | [系统提示词模板可编辑（按平台，存 SQLite）](./261105-uw877b-editable-system-prompt.md) | review | feat/261105-geaofb-deepseek-clipboard-paste | 2026-11-05 |
| 261108-sse2 | fix | [适配 DeepSeek 新版 SSE 流（命名事件 + 正文提取为 0）](./261108-sse2-deepseek-sse-v2.md) | doing | fix/261108-sse-stream-v2 | 2026-11-08 |
| 261109-8ms69z-cuko-api | feature | [Cuko API 客户端与独立工作窗口](./261109-8ms69z-cuko-api.md) | done | feat/261109-8ms69z-cuko-api | 2026-11-17 |
| 261123-q4h7tn-cuko-openai | feature | [Cuko 接入 OpenAI 兼容接口（Chat Completions）](./261123-q4h7tn-cuko-openai.md) | review | feat/261123-q4h7tn-cuko-openai | 2026-11-24 |
| 261126-q7mxk2-cuko-message-queue | feature | [Cuko 消息发送队列与插话](./261126-q7mxk2-cuko-message-queue.md) | done | feat/261126-q7mxk2-cuko-message-queue | 2026-11-26 |
| 261127-w3pd8n-cuko-default-workspace | fix | [Cuko 小问题修复（默认工作区 / 启动只开 Cuko / 未选模型弹窗）](./261127-w3pd8n-cuko-default-workspace.md) | done | fix/261127-w3pd8n-cuko-default-workspace | 2026-11-27 |
| 261130-h4n8qw-cuko-openai-attachments | feature | [Cuko OpenAI 协议支持附件（图片直发 / 其他文件句柄文本）](./261130-h4n8qw-cuko-openai-attachments.md) | review | feat/261130-h4n8qw-cuko-openai-attachments | 2026-11-30 |
| 261130-sweep-cuko-attachments | feature | [清理孤儿附件（删会话即删目录，启动清残渣）](./261130-sweep-cuko-attachments.md) | review | feat/261130-sweep-cuko-attachments | 2026-11-30 |
| 261201-m7x2qd-cuko-cli-provider | feature | [cuko 命令行：供应商一键把 Provider 配置推进 Cuckoo](./261201-m7x2qd-cuko-cli-provider.md) | doing | feat/261201-m7x2qd-cuko-cli-provider | 2026-12-01 |
| 261202-cedcea | feature | [内置模型网关：Capy 与 croli 直连](./261202-cedcea-builtin-model-gateway.md) | doing | feat/261202-cedcea-builtin-model-gateway | 2026-12-02 |
| 261202-k7m2qd | fix | [免费模型面板解耦 + 网关端口自动避让](./261202-k7m2qd-free-panel-gateway-port.md) | in_progress | fix/261202-k7m2qd-free-panel-gateway-port | 2026-12-05 |
| 261205-r3qb6b | feature | [Cuko 接入 Anthropic Messages API](./261205-r3qb6b-cuko-anthropic.md) | draft | feat/261205-r3qb6b-cuko-anthropic | 2026-12-05 |

共 45 个需求。
