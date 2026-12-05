---
id: 261202-k7m2qd
type: fix
title: 免费模型面板解耦 + 网关端口自动避让
status: in_progress
branch: fix/261202-k7m2qd-free-panel-gateway-port
created: 2026-12-02
updated: 2026-12-05
---

## 背景

1. 「获取免费模型」弹窗与其订阅都住在 ModelSelector 里，而 ModelSelector 只在 hasAnyModel 为真时渲染；零模型用户（新 userData、双开实例）点按钮无效，首启动也不弹窗。
2. 内置网关端口写死 3100，双开时第二个实例必定 EADDRINUSE，免费模型 provider 也写死指向 3100。

## 目标

- 弹窗与模型状态解耦：零模型也能打开。
- 网关从 3100 起探测，占用则 +1，最终端口写入 provider baseUrl。
- 启动时校验 cuckoo-free-api-model-cuko-api：不存在按最终端口新建；存在但端口不一致则改。

## 方案

- src/ui/cuko/app.tsx：把 freeOpen/freeStep/freeMsg、订阅 effect、弹窗 JSX 提到 App；ModelSelector 内按钮改为 requestCapyPanel('list')。
- src/gateway/endpoint.ts（新）：保存实际端口，导出 gatewayBaseUrl() / setGatewayPort()。
- src/gateway/server.ts：端口探测循环，EADDRINUSE 时 +1 重试。
- src/app/entry.ts：网关启动成功后 setGatewayPort(h.port) 并同步 provider。
- src/app/ipc/cuko.ts：ensureFreeProvider 使用 gatewayBaseUrl()，存在但 baseUrl 不符时更新；导出 syncFreeProviderPort。

## 验收

- [ ] 零模型状态下侧栏按钮能打开弹窗，首启动自动弹出
- [ ] 双开时第二个实例网关落在 3101，provider baseUrl 同步
- [ ] 单实例仍用 3100，旧数据无需迁移
- [ ] typecheck / test / lint / compile

## 附：2026-12-05 后续修正 — croli 思考命中率

### 实测结论

- 上游确实会返回 thinking：数据库 think 列有 3041 / 3498 / 4049 / 8163 / 9125 字节的记录，网关日志同步有「思考内容=有」
- 命中率不稳定（auto-router 随机）：
  - claude-opus-5.5 + thinking.budget_tokens=16384：约 7/10 命中
  - claude-opus-5.5 + thinking.budget_tokens=4096：约 0/2 命中
  - gpt-5.6-luna + reasoning_effort=medium：约 2/3 命中
  - DeepSeek-V4.1-Flash：全时段 0/168 命中
- 同问题同配置连续请求结果不同（5 连成功后 2 连失败再成功），与代码无关
- 同一账号用官方客户端也是时有时无（用户现场观察），不是本实现引入的回归

### 改动

- src/app/ipc/cuko.ts 的 applyReasoningMeta：
  - 档位从 low/medium/high/max 改为 off/high/max
  - high 与 max 的 value 都写死 16384（low/medium 对应预算太小，命中率 0）
  - defaultEffort 从 medium 改为 max
  - 每次刷新无条件覆盖（旧版 if (meta.reasoningEnabled) continue 导致已存在的行永远不会更新）
  - 新增 reasoningUnstable: true 标记
- src/ui/cuko/app.tsx：档位面板底部灰字提示「croli 免费池思考为随机触发，部分请求本次可能不返回思考」，仅对 reasoningUnstable: true 的模型显示
- src/app/cuko-openai.ts：ModelMeta 增加 reasoningUnstable?: boolean
- src/ui/cuko/composer-stats.ts：ReasoningMetaLike 增加 reasoningUnstable?: boolean

### 供应商显示名同步

- provider id 沿用 cuckoo-free-api-model-chat-completions-api（改 id 会连带库里模型行、面板路由、网关路径）
- 显示名从 Chat Completions API 版免费模型 改为 Anthropic Messages API 版免费模型（协议早已是 anthropic）
- ensureChatCompletionsProvider 把 name 也纳入同步：将来再改名只动一个常量

### 明确不做的

- 不做自动重试：会成倍消耗 token，且用户在界面上看不出区别
- 不改 /chat/completions 路径：目前已经能透传 reasoning_effort，差在模型侧（DeepSeek-V4.1-Flash 不认）
- 不引入「模拟官方客户端签名头」：未验证，风险大于收益
