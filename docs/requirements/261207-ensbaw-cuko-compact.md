---
id: 261207-ensbaw
type: feature
title: Cuko OpenAI 协议手动压缩上下文（干跑预览）
status: doing
branch: feat/261207-ensbaw-cuko-compact
created: 2026-12-07
updated: 2026-12-07
---

# Cuko OpenAI 协议手动压缩上下文（干跑预览）

## 背景

Cuko 的 OpenAI 协议每轮把 `cuko_messages` 里 `sent_text` 非空的行走按 rowid 原样重放（`cuko-runner.ts` 的 `streamOpenAiRound`），历史只增不减，长会话必然撞上下文窗口。

本需求分两步走。第一步（本档案）只做**干跑**：把压缩时真正要发给模型的请求拼出来、落成文件给人审。**零网络请求、零写库、零会话状态变更。** 审核通过后再实现真压缩。

设计参考 `deepseek-harness2` 的遮蔽式压缩：日志行不动，用 `shadowed_by` 标记哪段不参与重放；摘要调用重放同一段前缀（命中 KV 缓存），末尾追加压缩指令。

## 目标

- 一个入口，点一下生成预览文件，能看到"要烧多少 token、换回来多少"。
- 逐条列出每个工具块是保留全文还是占位，规则可核对。
- 整份请求（model / messages / 追加指令）原样可见，可复制、可 diff。
- 不发请求、不写库、不删任何文件。

## 方案

### 1. 数据与字段（下一步真压缩时才动）

- `cuko_messages` 加 `shadowed_by TEXT`，走 `ensureColumns` 幂等补列，不升 `CURRENT_DB_VERSION`。
- 检查点是新插的一行 user 消息，`content` 与 `sent_text` 都存摘要正文，按普通消息显示。
- 重放查询加 `AND shadowed_by IS NULL`。

### 2. 选段

- token 估算：中文按 1 字 1 token，其余按 4 字符 1 token。
- 从尾部往前累加，累到 `总 token × retainRatio`（默认 30%）为止，切点及之后保留，之前进入压缩段。
- **第一条 user 行永久保护**：系统提示词是拼进它的 `sent_text` 的（`composeFirstUserText`），遮蔽它等于永久丢掉系统提示词。

### 3. 工具结果规则（按块判定）

工具结果行的 `content` 是 tool-call part 数组（一行可含多个 cuckoo 块），所以能做到"读的换掉、写的留下"。命中任一即保留全文：

1. 从末尾数最近 3 个工具块；
2. 执行出错（`isError`，或 `bash` 输出含 `[exit code: N]`）；
3. 块代码里出现 `edit` / `write` / `deleteFile`。

其余替换为带调用参数的占位提示，例如「（工具结果已省略：read src/app/a.ts，需要时请重新调用）」。

### 4. 摘要提示词

中文八段：核心诉求 / 技术概念 / 文件与代码 / 错误与修复 / 未完成 / 当前进展 / 下一步 / 关键上下文。要求路径、命令、报错原文照抄，被省略的工具结果不许猜。

### 5. 产出

- `<projectDir>/.cuko-compact/preview-<YYYYMMDD-HHmmss>.md`：统计、工具块判定表、摘要指令、逐条 messages。
- 同名 `.json`：原始请求体，便于比对与后续真发。
- `.cuko-compact/` 加入 `.gitignore`。

### 6. 忙时行为

有轮次在跑时点压缩 → 直接拒绝并提示，不排队。

### 7. 本版不做（下一步）

- 真压缩：事务里 `UPDATE shadowed_by` + 插入检查点行 + 重放过滤。
- 压力触发（窗口 80%）、爆窗兜底、切模型前检查。
- 保留比例的设置页 UI（先给 IPC 参数 + 默认 0.3）。
- 检查点的折叠卡片。

## 验收标准

- 点按钮后生成 `.md` 与 `.json`，内容与"真发时会发的请求"逐字一致（除额外参数外）。
- 预览里能逐条核对：哪些工具块保留、哪些占位、为什么。
- 压缩段 + 保留窗口的 token 加起来等于全量估算。
- 第一条 user 行不在压缩段内。
- `npm run typecheck` / `npm test` / `npm run lint` / `npm run compile` 全绿。
- 真机点一次，确认生成的文件能打开、内容正确，会话状态零变化。

## 验证记录

- `npm run typecheck`：三个 tsconfig 全过。
- `npm run lint`：0 errors（34 个 warning 全在 examples / templates / scripts / 他人测试里）。
- `npm test`：3 个文件 8 个用例失败（clipboard-paste / McpCallTool / McpQueryTools），在干净 master 上同样失败，属历史遗留，与本需求无关。
- `npm run compile`：成功；`src/tools/api.d.ts`、`src/ui/shell.html` 属生成物漂移，已还原，不进本次改动。
- 真机验证：待执行（点按钮生成预览、核对文件内容、确认会话零变化）。

## 遗留

- 图片/附件：OpenAI 协议当前不发附件（`cuko-runner.ts` 遇附件直接拒绝发送），压缩段的图片自然不进请求；磁盘文件不删。
- 摘要模型用当前模型（重放前缀以命中缓存），不指定更便宜的模型。
- 真实压缩、压力触发、设置页、折叠卡片见第 7 节。
