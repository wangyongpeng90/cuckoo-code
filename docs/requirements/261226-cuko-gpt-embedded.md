---
id: 261226-cuko-gpt-embedded
type: feature
title: 内置 ChatGPT Cuko API Provider（整合 cuko-api-gpt）
status: done
branch: feat/261226-cuko-gpt-embedded
created: 2026-12-26
updated: 2026-12-26
---

# 内置 ChatGPT Cuko API Provider（整合 cuko-api-gpt）

## 背景

[cuko-api-gpt](https://github.com/wangtunan90/cuko-api-gpt) 是一个独立的 Node 服务：通过 CDP 驱动一个
独立的 Chrome 登录 chatgpt.com，把 ChatGPT 网页版聊天暴露成符合 Cuko API v1 契约的 HTTP/SSE 服务
（Stateful Provider）。用户要在 Cuckoo Code 里用上它，得：

1. 另外下载 / 运行一个程序（`cuko-api-gpt.exe` 或 `npm start`）；
2. 浏览器打开它的管理台（默认 `http://127.0.0.1:3001/`）添加账号、登录 ChatGPT；
3. 回到 Cuckoo 设置 → Cuko API → 手动添加 Provider（填地址、选协议、获取模型、保存）。

两步走、两套界面、两个进程，对普通用户门槛高，也容易在「端口 / 协议 / 地址」上填错。

本次把 cuko-api-gpt 作为**内置服务**整合进 Cuckoo Code：一个安装包、一个进程、一套设置界面，
启动即用，账号自动变成 Cuko 的模型。

## 目标

1. 把 cuko-api-gpt 的 bridge 代码移植进 `src/app/cuko-gpt/`，在主进程内以 `http.Server` 运行（不再单独起进程 / exe）。
2. 应用启动后按设置自动启动内置服务（默认开启），退出时停止；端口冲突等错误只提示，不影响应用启动。
3. 设置页新增「ChatGPT 本地服务」：服务状态 / 开关 / 启停 / 端口、账号管理（添加并启动 Chrome、登录检查、改名、删除）、配置方案、使用步骤。
4. 账号自动同步为 Cuko 的 Provider（固定 `id = cuko-gpt`，名称「ChatGPT 网页版（内置）」，协议 `cuko`，地址 = 内置服务地址），
   用户在 Cuko 窗口的模型选择器里直接能选到，不用手动填地址 / 拉模型。
5. 数据全部落在 `<userData>/cuko-gpt`（不写安装目录），打包时随安装包带上管理台页面（extraResources）。
6. 保留原 HTTP 管理接口（`/api/*`）与管理台页面，老用户习惯的调用方式（curl、外部客户端连 `http://127.0.0.1:3001`）不变。

## 非目标

- 不整合 `cuko-api-quick`（Amazon Quick 版）等其它姊妹项目（架构相同，可照此模式再接入）。
- 不改 Cuko API 协议本身，不改 ChatGPT 页面的驱动逻辑（extractor / driver 原样移植）。
- 不处理附件（上游当前版本也不支持文件输入，请求带 file 会返回 400）。

## 架构

```
┌──────────────────────────── Cuckoo Code（Electron 主进程） ────────────────────────────┐
│                                                                                        │
│  entry.ts ── app.whenReady ──▶ cuko-gpt-host.ts（宿主：开关 / 自动启动 / 同步 Provider） │
│                                    │                                                   │
│                                    ▼                                                   │
│  ipc/cuko-gpt.ts ◀── IPC ──▶  cuko-gpt/index.js（service：start/stop/status + 管理操作）│
│        ▲                         │                                                     │
│        │                         ├─▶ server.js  http.Server：/v1/models /v1/responses   │
│  preload（cukoGptAPI /          │                /api/* 管理接口、/ 管理台页面           │
│  shellAPI.cukoGpt*）            ├─▶ admin.js   账号 / 配置方案 / 健康检查（HTTP 与 IPC 共用）│
│        ▲                         ├─▶ core.js    accounts.json / config-profiles.json / 启动 Chrome
│        │                         ├─▶ cdp-connection.js  chatgpt-driver.js  extractor.js  │
│  设置 → ChatGPT 本地服务          └─▶ session-store.js / logger.js / runtime-config.js     │
│  （cuko-gpt-settings.tsx）              │                                               │
│                                          ▼                                               │
│                     <userData>/cuko-gpt/{accounts.json, config-profiles.json,            │
│                       config.json, sessions.json, profiles/<模型ID>/, logs/}             │
│                                                                                        │
│  同步：syncProviderToCuko() ──▶ cuckoo.db 的 cuko_providers / cuko_models（id = cuko-gpt）│
└────────────────────────────────────────────────────────────────────────────────────────┘
                    │ CDP（独立 Chrome，调试端口 9333 起）
                    ▼
              chatgpt.com（用户手动登录，登录态保存在 profiles/<模型ID>）
```

数据流（一次对话）：

1. 用户在 Cuko 窗口选模型 `gpt-main`（来自 Provider `cuko-gpt`）发消息；
2. Cuko 运行器按 Cuko API 协议请求 `POST http://127.0.0.1:3001/v1/responses`（SSE）；
3. 内置服务找到账号 → 通过 CDP 连接该账号的 Chrome（没开就自动拉起）→ 检查登录态 → 导航到首页或会话页 →
   填入文本 → 点击发送 → 拦截 `/backend-api/conversation` 流 → 边解析边推 `event: message` → `event: done`；
4. `conversation_id` 映射为 `providerSessionId` 落盘（sessions.json），重启后仍可续接。

## 方案

### 1. 代码移植（`src/app/cuko-gpt/`）

上游 `bridge/*.js` 基本原样保留（`input.js` `sse.js` `extractor.js` `chatgpt-driver.js` `cdp-connection.js` `default-config.js`），
只改「独立进程」相关的部分：

| 文件 | 改动 |
|---|---|
| `app-paths.js` | 数据目录不再写死 `项目根/data`，改为 `setDataDir()` 注入 + `getDataDir()` 读取（默认 `<userData>/cuko-gpt`） |
| `runtime-config.js` | 配置文件路径按数据目录动态解析；新增 `writeRuntimePort()` 给设置页改端口用 |
| `logger.js` | 日志写 `<数据目录>/logs/cuko-gpt-YYYY-MM-DD.log`；`teeConsoleToFile()` 幂等（服务重启不会重复包 console） |
| `session-store.js` | 路径动态化 |
| `core.js` | 路径动态化；Chrome 候选路径补 macOS / Linux |
| `admin.js` | **新增**：把上游 `/api/*` 路由里的账号 / 配置方案 / 健康检查逻辑抽成与传输无关的函数，HTTP 与 IPC 共用 |
| `server.js` | 由 `bridge/index.js` 拆出：`createCukoServer({version, adminHtmlPath})` 返回未监听的 `http.Server`；去掉模块加载即 `listen`、`process.exit`、`SIGINT` |
| `index.js` | **新增**：`createCukoGptService({dataDir, version, adminHtmlPath, skipChrome?, port?})` → `{start, stop, restart, getStatus, setPort, listAccounts, createAccount, ...}` |

`src/app/cuko-gpt/` 下的文件是 `.js`（上游就是 ESM JS，`tsconfig` 已开 `allowJs`，`tsc -p tsconfig.build.json` 会原样编到
`out/src/app/cuko-gpt/`），方便以后跟上游同步；新增的 TS 胶水代码（host / ipc / 设置页）按项目惯例是 `.ts(x)`。

### 2. 主进程宿主（`src/app/cuko-gpt-host.ts`）

- `getCukoGptService()`：懒创建 service，注入 `dataDir = <userData>/cuko-gpt`、`version = app.getVersion()`、
  `adminHtmlPath`（打包后在 `process.resourcesPath/cuko-gpt/ui/index.html`，开发时在 `resources/cuko-gpt/ui/index.html`）。
- `initCukoGpt()`：`app.whenReady` 后调用；设置键 `cukoGpt.enabled`（缺省视为开启）为 `'0'` 时跳过；启动成功打日志。
- `startCukoGpt()` / `stopCukoGpt()` / `restartCukoGpt()` / `setCukoGptEnabled(bool)` / `setCukoGptPort(port)`。
- `syncProviderToCuko()`：把账号写成 Cuko Provider `cuko-gpt`：
  - Provider 不存在就插入（`protocol = cuko`，`api_key = NULL`，`base_url = 内置服务地址`），存在就更新名称 / 地址；
  - 账号 → `cuko_models`（`model_id = modelId`，`name = displayName`，`source = api`，`listed = 1`）；
    已存在只更新名称并保留 `user_meta`（用户对模型的修改不丢）；
  - 账号被删 → 对应模型删除。
- `openCukoGptAdmin()` / `openCukoGptDataDir()`：系统浏览器打开管理台 / 文件管理器打开数据目录。
- `entry.ts`：`app.whenReady` 里调用 `initCukoGpt()`；`before-quit` 的 `Promise.all` 里加 `stopCukoGpt()`。

### 3. IPC 与 preload

- `src/app/ipc/cuko-gpt.ts`：`registerCukoGptIpc()`，在 `ipc/index.ts` 注册。统一 `cuko-gpt:*` 前缀：
  `get-status` `set-enabled` `start` `stop` `restart` `set-port` `list-accounts` `add-account` `update-account`
  `delete-account` `open-account` `check-account` `list-profiles` `create-profile` `update-profile` `delete-profile`
  `sync-provider` `open-admin` `open-data-dir`。所有 handler 返回 `{ ok, ... }` 不抛异常；账号类操作成功后自动 `syncProviderToCuko()`。
- preload：
  - `cuko-preload.ts`（Cuko 窗口）暴露 `window.cukoGptAPI`；
  - `shell-preload.ts`（主窗口）在 `shellAPI` 上加 `cukoGpt*` 方法；
  - 设置页用 `gptApi()` 适配两种窗口。

### 4. 设置页（`src/ui/shell/scripts/pages/cuko-gpt-settings.tsx`）

- 注册在 `settings-react.tsx` 的 NAV：`ChatGPT 本地服务`（Cuko 窗口与主窗口都显示，`cukoGptAPI` / `shellAPI.cukoGptGetStatus` 任一存在即可）。
- 四张卡片：
  1. **内置 ChatGPT 服务**：状态徽标（运行中 / 已停止 / 已关闭）、地址、开关（关闭 / 启用内置服务）、重启、端口输入 + 保存端口、浏览器打开管理台、打开数据目录、错误信息（`white-space: pre-line`）。
  2. **账号（模型）**：表格（模型 ID / 显示名称 / 调试端口 / Chrome 状态 / 配置方案 / 操作 / 健康检查）+ 添加行（模型 ID、显示名称、配置方案、「添加并启动 Chrome」）。
     - 「打开」= 启动 / 聚焦该账号的 Chrome；「检查」= 健康检查（正常 / 需要登录 / 异常 + 说明，内联显示）；「改名」= `ckPrompt`；「删除」= 两次 `ckConfirm`（删账号 → 是否同时删登录数据）。
     - 每 5 秒刷新状态与账号列表。
  3. **配置方案**：选择方案（默认只读）、复制新建、保存方案（JSON 校验）、删除方案（使用它的账号回退默认）。
  4. **怎么用**：四步说明 + 「立即同步到 Cuko」+ Provider ID / 地址展示。
- Cuko 窗口的 `src/ui/cuko/index.html` 补上了 `#input-modal` DOM（`ckPrompt` 依赖；与之前补 `#ck-dialog` 同一类坑）。

### 5. 打包与资源

- `package.json`：`dependencies` 加 `chrome-remote-interface@^0.34.0`；
  `build.extraResources` 加 `{ "from": "resources/cuko-gpt", "to": "cuko-gpt" }`。
- `resources/cuko-gpt/ui/index.html`：上游管理台页面（`/` 路由用；设置页已覆盖同样能力，保留给浏览器直接访问）。
- `src/ui/cuko/built.html` 是 `.gitignore` 的构建产物；`src/ui/shell.html` 是提交在仓库里的生成物（pre-commit 会重建）。

## 验收标准

- [x] 应用启动后内置服务自动监听 `127.0.0.1:3001`（或 config.json 里的端口），`GET /v1/models` 返回账号列表。
- [x] 设置 → ChatGPT 本地服务：可开关、重启、改端口（自动重启并同步 Provider 地址）。
- [x] 添加账号 → 启动独立 Chrome（独立 profile、调试端口 9333 起）→ 登录后「检查」显示正常。
- [x] 账号自动同步为 Cuko Provider `cuko-gpt`：Cuko 窗口模型选择器直接可见；改名 / 删除账号同步更新 / 移除模型。
- [x] 关闭内置服务：Provider 与模型保留，服务停止；重新启用后恢复。
- [x] `POST /v1/responses` 校验行为与上游一致（缺字段 / 非法 type / compress 带 sessionId / 文件输入 / 空文本 / 未知 sessionId / 未知模型 → 400 对应 code）。
- [x] 原有 Cuko API / OpenAI 协议 / 网页版窗口行为不变；`npm run typecheck` 0 错误；`npm run compile` 成功；
      `npx vitest run` 新增 29 个用例全过（其余 9 个失败为基线既有问题：clipboard-paste 5 + apiMetas.usage 4）。

## 测试

- `test/cuko-gpt-service.test.js`（22 个用例）：服务启停 / 端口 / `/api/info` / 管理台页面、账号 CRUD 与端口递增、
  健康检查离线返回 error、配置方案 CRUD 与回退、`/v1/responses` 的 8 种校验错误。
- `test/cuko-gpt-host.test.js`（7 个用例）：内存数据库 + 临时 userData + electron 替身，验证默认状态、开启后自动建 Provider、
  账号 ↔ 模型同步（新增 / 改名 / 幂等 / 删除）、改端口重启并更新 Provider 地址、非法端口拒绝、关闭保留配置、`initCukoGpt` 尊重开关。

## 已知限制 / 后续

1. ChatGPT 页面驱动逻辑原样沿用上游（选择器、ProseMirror 写入、点击发送等），ChatGPT 前端改版可能需要同步上游更新。
2. 文件附件仍不支持（与上游一致）；Cuko 侧发附件会被 Provider 以 400 拒绝。
3. 关闭服务后 Provider 仍在列表里，选中它的模型发消息会连接失败（设置页有状态提示，可在 Cuko API 设置里手动删除该 Provider）。
4. 自动同步只在服务启动成功时进行；若用户手动删除了 Provider `cuko-gpt`，下次启动会重新创建。
5. 非 Windows 平台 Chrome 路径靠 `chromePath` 配置或常见路径探测（macOS 已加 `/Applications/Google Chrome.app/...`）。

---

## 追加：后台运行浏览器（不显示窗口）

**问题**：整合版启动 Chrome 时会在前台弹出窗口；服务按需拉起浏览器（首次请求 / 应用启动后）时抢焦点，日常使用干扰大。

**方案**：

1. **运行时配置**：`config.json` 新增 `headless`（默认 `true`）。`resolveRuntimeConfig()` 返回 `headless`，`writeRuntimeHeadless()` 负责持久化；设置页开关 / IPC `cuko-gpt:set-headless` 修改，对之后拉起的 Chrome 生效，无需重启服务。
2. **启动参数**（`core.js` 的 `buildChromeArgs()`，纯函数便于测试）：
   - 默认无头：`--headless=new --window-size=1280,900 --hide-scrollbars --mute-audio`；
   - UA 处理：`--headless=new` 默认 UA 带 `HeadlessChrome/`，用本机 Chrome 真实版本号（Windows 读安装目录版本子目录，macOS/Linux 跑 `chrome --version`）拼成普通 Chrome UA，通过 `--user-agent=` 传入；`extraArgs` 里自己写了 `--user-agent` 时不覆盖；
   - `opts.visible = true` 强制可见窗口（登录用），不带上述无头参数。
3. **账号操作**（`admin.js`）：
   - `createAccount` 按默认配置在后台启动；
   - `openAccount`（设置页「显示窗口登录」/ HTTP `POST /api/accounts/:id/open`）改为异步：若当前是后台无头实例，先 `closeConnection` + `closeAccountBrowser`（CDP `Browser.close` 优雅退出，等端口释放，Cookie 落盘），再以 `{ visible: true }` 启动同一 `profiles/<modelId>`；已经在前台窗口运行时只把窗口提到前台；账号处理请求中（`activeModels`）拒绝切换；
   - `deleteAccount` 在删除（尤其是 purge 登录数据）前先关闭该账号的 Chrome，避免目录被占用；
   - 登录态检查 `login_required` 的提示改为「点『显示窗口登录』…」。
4. **设置页**：服务卡片增加「后台运行 Chrome（不显示窗口）」复选框；账号行按钮「打开」改为「显示窗口登录」；添加账号按钮 / 提示 / 使用步骤文案同步更新。
5. **兼容**：HTTP `/api/info` 返回 `headless`；原管理台按钮同步改名。旧数据目录没有 `headless` 字段时按默认 `true` 处理。

**测试**：`test/cuko-gpt-background.test.js` 覆盖启动参数（默认无头 / visible / 显式覆盖 / UA / extraArgs）、配置持久化、`/api/info`、关闭未运行浏览器、openAccount 404；沙箱内用真实 Chromium 验证了无头启动、CDP 页面 target 出现、UA 不含 `HeadlessChrome`、`closeAccountBrowser` 能关闭实例并释放端口。

---

## 追加：代码优化与健壮性（PR 前整理）

1. **退出 / 停止服务时优雅关闭所有账号的 Chrome**：Chrome 是 `detached` 启动的，原实现退出应用后后台无头实例会残留（占内存、占登录数据目录）。`core.js` 新增 `closeAllAccountBrowsers()`（并行 `CDP Browser.close`，带短探测超时），`service.stop()` 在关闭 HTTP 服务前调用；`before-quit` 已经会等待 `stopCukoGpt()`，退出时 Cookie 也能落盘。
2. **端口切换失败自动回滚**：`setCukoGptPort()` 记录原端口，新端口重启失败（被占用等）时把 `config.json` 写回原端口并重新拉起服务，返回「已恢复原端口」提示，不再让服务停在不可用状态。
3. **调试端口占用自动跳过**：`createAccount()` 改为异步，按「已有最大端口 + 1」逐个探测端口是否可绑定（`net.Server.listen`），跳过被其它程序或残留 Chrome 占用的端口；账号新增用 Promise 链串行化，避免并发添加拿到同一端口。
4. **HTTP 服务只接受本机同源请求**：`server.js` 校验 `Host` 必须是回环地址（`127.0.0.1` / `localhost` / `[::1]`），带 `Origin` 时必须同源，否则 403。防止任意网页通过 `fetch('http://127.0.0.1:3001/...')` 偷改账号 / 删数据 / 消耗额度；Cuko 主进程请求不带 `Origin`，不受影响。
5. **请求体超限返回 413**：`readBody()` 累计字节数（上限 50MB），超限抛 `body_too_large`，外层统一返回 `413 invalid_request`。
6. **测试隔离**：`skipChrome` 透传到 `createCukoServer()` 的 HTTP 添加账号路由，测试里不再误拉起真实 Chrome；`admin.js` 复用 `core.portReady()`，去掉重复的端口探测实现。
7. **设置页轮询**：页面隐藏（`document.visibilityState === 'hidden'`）时跳过 5s 轮询，上一次未完成时防重入，切回可见时立即刷新。
8. **测试**：新增本机来源校验（跨站 403 / 同源与无 Origin 放行）、调试端口占用跳过、端口切换失败回滚、批量关闭浏览器等用例；cuko-gpt 相关 3 个测试文件共 45 个用例通过，全量 1266 通过（9 个失败为上游基线既有问题）。

