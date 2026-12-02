---
id: 261201-m7x2qd-cuko-cli-provider
type: feature
title: cuko 命令行：供应商一键把 Provider 配置推进 Cuckoo
status: doing
branch: feat/261201-m7x2qd-cuko-cli-provider
created: 2026-12-01
updated: 2026-12-01
---

# cuko 命令行与供应商一键接入

## 背景

模型供应商程序（第三方本地服务）现在只能在自己的页面上显示 baseUrl 和密钥，用户手动复制到 Cuckoo 设置页，再点「获取可用模型」「保存配置」。目标是一个按钮：供应商点下去，Cuckoo 里 Provider 与模型直接配好。

## 决策（2026-12-01 逐条确认）

| # | 决策 | 结论 |
|---|---|---|
| 1 | 供应商界面 | 桌面应用，按钮直接 spawn 命令 |
| 2 | 命令名 | cuko（做成一处常量） |
| 3 | 入口实现 | 自带 node + resources/cli/cuko.js + shim |
| 4 | PATH | 启动时自注册：Win 写注册表、Unix 建软链、便携版跳过、设置页可关 |
| 5 | 命令范围 | 只做 cuko provider add |
| 6 | 应用依赖 | 必须经过应用；连不上自动拉起，最多等 15 秒 |
| 7 | 密钥 | 走主进程 save-provider，safeStorage 加密 |
| 8 | 写入确认 | 静默写入 + 界面 toast |
| 9 | 参数 | 命令行参数 + --key-stdin |
| 10 | 窗口 | 一律打开设置页并聚焦 |
| 11 | 幂等 | 按 id 匹配，缺省由 host:port 生成，保留 user_meta |
| 12 | 拉模型失败 | 仍保存 Provider，模型留空，非 0 退出码 |
| 13 | 默认模型 | 仅当前没有 active 时设为默认 |
| 14 | Web 深链 | 暂不做 |

## 方案

1. 入口：resources/cli/cuko.js 加平台 shim（cuko.cmd / cuko），由打包自带的 node 运行（resources/runtime/<platform>/bin/node）
2. 通道：主进程监听本地命名管道（Windows）或 unix socket（macOS/Linux），一行一条 JSON，带 token 鉴权
3. 命令：cuko provider add --url ... [--name] [--protocol] [--id] [--key-stdin] [--json]
4. 应用没在跑：拉起后轮询连接，最多 15 秒，超时退出码 3
5. 写库：把 save-provider 的逻辑抽成 cuko-provider-store.ts，IPC 与 CLI 共用；密钥仍由 safeStorage 加密
6. 幂等：id 缺省由 host:port 归一化生成；已存在则更新，模型按 id 合并，保留 user_meta
7. 拉模型失败：仍保存 Provider，模型留空，退出码 4
8. 默认模型：当前没有 active 时写入 active_provider / active_model（与 app.tsx 兜底一致）
9. 界面：静默写入 + toast，并打开设置页聚焦
10. PATH：启动时自注册，写入用 REG_EXPAND_SZ 并广播 WM_SETTINGCHANGE；Unix 软链到 /usr/local/bin 或 ~/.local/bin

## 接口

命令行发给应用的请求（一行 JSON）：

{"id":"1","token":"...","cmd":"provider.add","args":{"url":"http://127.0.0.1:8787","name":"Capy","protocol":"openai","id":"127-0-0-1-8787","apiKey":"..."}}

应用回给命令行（一行 JSON）：

{"id":"1","ok":true,"data":{"providerId":"127-0-0-1-8787","name":"Capy","modelCount":24,"activeSet":true}}

退出码：0 成功；2 参数错误；3 应用不可用；4 写入成功但拉模型失败；5 鉴权失败。

## 验收

- 开发态：node resources/cli/cuko.js provider add --url ... 写入成功并打开设置页
- 幂等：同地址连点两次，Provider 只有一条，user_meta 保留
- 失败路径：地址不可达时 Provider 仍在、模型为空、退出码 4
- 打包态：安装后新开终端能敲 cuko；卸载后 PATH 不留死路径
- 单测：参数解析、id 归一、分帧、合并语义、退出码映射

## 风险

- 管道访问控制：加 userData 下的 token 文件，靠目录 ACL 保护
- PATH 必须用 REG_EXPAND_SZ 写，否则 %USERPROFILE% 被固化成绝对路径
- 自带 node 随包升级，CLI 只用 node:net / fs / path，不碰实验 API
