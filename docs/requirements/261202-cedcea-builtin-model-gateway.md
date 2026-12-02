---
id: 261202-cedcea
type: feature
title: 内置模型网关：Capy 与 croli 直连
status: doing
branch: feat/261202-cedcea-builtin-model-gateway
created: 2026-12-02
updated: 2026-12-02
---

# 内置模型网关

## 背景

供应商现在是一个独立进程（cuko-provider-capy）：用户要装两份、占两个端口、重启两次才能换一行代码。
目标是把运行时搬进主进程，模型请求仍以 HTTP API 交互，旧地址 127.0.0.1:3100 保持不变。

## 决策（2026-12-02 逐条确认）

| # | 决策 | 结论 |
|---|---|---|
| 1 | 入口划分 | Capy 走 Cuko 协议，croli 走 OpenAI 兼容，两个入口 |
| 2 | 账号模型 | 一个实例支持多 croli 账号 |
| 3 | 模型命名 | 账号别名/模型名，按第一个斜杠切分 |
| 4 | 凭据存储 | 复用 DPAPI，不用凭据管理器 |
| 5 | 故障转移 | 不自动跨账号切换，指定谁就用谁 |
| 6 | 运行时位置 | 搬进主进程，不再需要外部进程 |
| 7 | 本地端点 | 内置也开本地 HTTP，UI 与第三方共用 |
| 8 | 路径 | 一个端口两条前缀：/cuko/v1 与 /v1 |
| 9 | 端口 | 固定 3100，老用户配置不用动 |
| 10 | 老版本占用 | 启动探测旧 provider，提示接管并沿用配置 |
| 11 | 实施顺序 | 先搬 Capy 保持行为一致，再接 croli |
| 12 | 目录 | 新建 src/gateway/，不塞进 providers 或 app |

## 方案

    src/gateway/server.ts        3100 监听、路由、健康检查
    src/gateway/sse.ts           OpenAI SSE 写出与中断处理
    src/gateway/errors.ts        统一错误码
    src/gateway/backends/capy/   realtime 订阅、设备隧道、end_turn 判定
    src/gateway/backends/croli/  设备签名、csk 换取、模型目录
    src/gateway/store.ts         账号与端口配置（DPAPI 加密）

依赖只往下走：gateway 依赖 infra 与自身 backend，不碰 bridge / session。

## 接口

| 路径 | 协议 | 用途 |
|---|---|---|
| GET /cuko/v1/models | Cuko | Capy 模型列表 |
| POST /cuko/v1/chat/completions | Cuko | Capy 单轮 |
| GET /v1/models | OpenAI | croli 模型列表，id 带账号别名 |
| POST /v1/chat/completions | OpenAI | croli 单轮，别名决定账号 |
| GET /health | 内部 | 端口、各 provider 凭据状态 |

croli 模型 id 形如 work/gpt-5.6-luna，按第一个斜杠切出别名；别名不存在回 404 model_not_found。

## 分阶段

| 阶段 | 内容 | 状态 |
| --- | --- | --- |
| P1 | 搬 Capy：路由、realtime、end_turn，行为与旧进程逐条对照 | 进行中 |
| P2 | 接 croli：签名、csk、模型目录、多账号命名 | 待做 |
| P3 | 设置页：两张卡片、端口占用提示、凭据状态 | 待做 |
| P4 | 旧进程接管：探测 3100、提示关闭、配置沿用 | 待做 |

## 验收

- 旧进程停掉后，同样的请求打到 3100 行为不变：正文、思考、usage、结束语义一致。
- curl 能复现 UI 的每一次调用，日志只有一份。
- 端口被占时给出人话提示，不是 EADDRINUSE。
- 多账号下 work/ 与 personal/ 模型互不影响，额度归属可从日志看出。
- typecheck / test / lint / compile 全绿，且真机 npm start 验证。

## 风险

1. Capy 的 realtime 判定很脆（finish、turn-end、end_turn 三者语义不同），搬迁必须逐条对照日志。
2. croli 是私有协议，签名串随时可能变；设备登记字段仍未确认，零安装路线未定。
3. 内置服务与旧进程同名端口，迁移期要处理两个进程抢 3100。
