---
id: 261202-k7m2qd
type: fix
title: 免费模型面板解耦 + 网关端口自动避让
status: in_progress
branch: fix/261202-k7m2qd-free-panel-gateway-port
created: 2026-12-02
updated: 2026-12-02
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
