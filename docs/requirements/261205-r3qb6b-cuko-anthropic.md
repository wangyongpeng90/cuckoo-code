---
id: 261205-r3qb6b
type: feature
title: Cuko 接入 Anthropic Messages API
status: draft
branch: feat/261205-r3qb6b-cuko-anthropic
created: 2026-12-05
updated: 2026-12-05
---

# Cuko 接入 Anthropic Messages API

## 背景

Cuko 目前支持两种协议：Cuko API（有状态，客户端只发增量）与 OpenAI Chat Completions（无状态，每轮重放全量历史）。
本需求新增第三种协议 `anthropic`，对接 Anthropic Messages API 及兼容中转。
参考实现：deepseek-harness2（packages/llm/llm-deepseek、packages/llm/llm-pi-ai）。

## 已确认决策（2026-12-05 逐条与用户确认）

| # | 决策 | 说明 |
|---|---|---|
| 1 | 范围 | 文本 + 思考档位 + 图片 + cache_control + 模型列表刷新；PDF 不做 |
| 2 | 认证 | 官方与兼容中转都支持；认证方式下拉 x-api-key / Bearer / 两者都发（默认两者都发）；anthropic-version 固定 2023-06-01 |
| 3 | system | 沿用现有规则：系统提示词 + 分隔线 + 第一句用户话，放第一条 user 消息；sent_text 机制不变 |
| 4 | 思考 | 复用推理档位表，API 参数值即 budget_tokens；off 不发 thinking；预算须不小于 1024 且小于 max_tokens |
| 5 | max_tokens | 三级兜底：请求参数 → 模型目录 → 默认 8192；始终发送 |
| 6 | 缓存 | 双断点：首条 user 末尾 + 最后一条消息末尾；ephemeral 5 分钟 |
| 7 | 图片 | Anthropic image block（base64），沿用现有附件落库 / 重放 / 上限；PDF 不做 |
| 8 | 模型目录 | GET /v1/models 刷新 + 内置前缀表（claude-opus* / claude-sonnet* / claude-haiku*） |
| 9 | /v1 | 统一为 harness 语义：路径结尾是 /v1 则原样，否则补 /v1；不做原样模式；设置页文案改「API 根地址」，填了完整端点时给黄色提示（只提示不改值） |
| 10 | 协议推断 | 不扩展 anthropic；现有 openai / cuko 推断原样保留 |
| 11 | 错误 | 归一六类 AUTH / QUOTA / RATE_LIMIT / CONTEXT_WINDOW_EXCEEDED / INVALID_REQUEST / SERVER；529 与流内 overloaded / rate_limit / 5xx 可重试；尊重 retry-after |
| 12 | 测试 | 纯函数单测 + 假 Anthropic 服务集成测试（照 runner-openai 范本） |
| 13 | 流程 | 建需求档案 + 分支；一次性实现，分块 typecheck / test / lint |
| 14 | 交付 | 完成后提交到分支；是否推送 / 开 PR 另行确认 |

## 协议要点（与 OpenAI 协议的差异）

- 端点：POST {apiRoot}/messages；apiRoot = baseUrl 去尾斜杠，路径结尾是 /v1 则不加，否则补 /v1
- 请求头：content-type: application/json、accept: text/event-stream、anthropic-version: 2023-06-01，认证头按设置
- 请求体：model / max_tokens / messages / stream: true；不发送顶层 system（决策 3）；thinking 与 cache_control 按档位与断点注入
- 流事件：message_start、content_block_start、content_block_delta、content_block_stop、message_delta、message_stop、ping、error
- usage：input_tokens / output_tokens / cache_read_input_tokens / cache_creation_input_tokens；total 自行相加
- stop_reason：end_turn / max_tokens / stop_sequence / refusal（本协议不使用 tool_use，工具仍是 cuckoo 代码块）
- 错误码：invalid_request_error、authentication_error、permission_error、not_found_error、request_too_large、rate_limit_error、api_error、overloaded_error（HTTP 529）

## 实施步骤

1. 纯函数 `src/app/cuko-anthropic.ts`：apiRoot 拼接、请求体构建（含 thinking / cache_control）、SSE 流解析、usage 归一、错误分类、模型列表解析、内置前缀表、档位映射
2. 运行器 `src/app/cuko-runner.ts`：新增 streamAnthropicRound，按协议分流；重试与停止沿用现有骨架
3. 数据库 / IPC：cuko_providers 增加认证方式列；protocol 允许 anthropic；刷新模型时套用内置表
4. 设置页：协议下拉加 anthropic、认证方式下拉、思考预算文案、API 根地址文案与完整端点提示
5. 测试：`test/cuko-anthropic.test.js`、`test/cuko-runner-anthropic.test.js`

## 验收标准

- [ ] typecheck / test / lint / compile 全绿
- [ ] 真实 Anthropic 或兼容中转跑通多轮对话，第二轮 cache_read_input_tokens 大于 0
- [ ] 思考档位生效；off 时不发送 thinking
- [ ] 图片请求成功；被拒图时降级为句柄文本
- [ ] 529 / 断流自动重试；用户停止行为与 OpenAI 协议一致
- [ ] 设置页协议切换、认证方式保存与回显正确
