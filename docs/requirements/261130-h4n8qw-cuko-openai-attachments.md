---
id: 261130-h4n8qw-cuko-openai-attachments
type: feature
title: Cuko OpenAI 协议支持附件（图片直发 / 其他文件句柄文本）
status: review
branch: feat/261130-h4n8qw-cuko-openai-attachments
created: 2026-11-30
updated: 2026-11-30
---

# Cuko OpenAI 协议支持附件（图片直发 / 其他文件句柄文本）

## 背景

\`261123-q4h7tn-cuko-openai\` 让 Cuko 能接 OpenAI 兼容的 Chat Completions 接口，但附件是硬拒绝的：\`prepareOpenAiUserTurn\` 看到附件就直接返回「当前模型暂不支持附件，请移除附件后再发送」（\`src/app/cuko-runner.ts\`）。

附件本身早就做完了：界面把文件传到 \`<userData>/cuko-attachments/<sessionId>/<messageId>/<i>.<ext>\`，消息里只存相对路径（\`{ v:1, text, attachments:[{ filename, mimeType, path }] }\`，见 \`261109-8ms69z-cuko-api\`），\`cuko:read-attachment\` 能取回字节。

缺的是最后一步：**字节怎么进请求体**。这一步做错，前缀缓存会整段失效——这才是本需求真正要设计的东西。

## 1. 目标与非目标

目标：

- OpenAI 协议会话能发图片（模型支持视觉时）。
- 其他文件（PDF / Word / Excel / 文本）能发出去，模型知道它是什么、在哪、怎么读。
- 每轮请求与上一轮**逐字节前缀相同**，尽可能命中服务端前缀缓存。

非目标：

- 不做 PDF/Word/Excel 的文本抽取（模型靠自己的工具读）。
- 不做服务端文件上传（\`/v1/files\` + \`file_id\`），不做 Responses API 的 \`input_file\`。
- 不改 Cuko API（SSE）协议的附件行为。

## 2. 附件进请求体的形态

| 类型 | 形态 | 理由 |
| --- | --- | --- |
| 图片（png/jpeg/webp/gif） | \`{ type:'image_url', image_url:{ url:'data:<mime>;base64,<字节>' } }\` | 只有发字节模型才看得见 |
| 其他文件 | 文本段里的句柄：\`[附件] 名称（大小，类型，sha256:xxx）\` + 路径 + 一句「需要内容时用 read / pwsh 按路径读取。」 | Chat Completions 没有通用文件 part；内联 base64 又贵又常被 400 |

消息装配规则：

- 文本段在前，图片段按「行序 → 行内清单序」追加。
- 相邻同角色合并时：先拼所有文本，再按行序追加所有图片。
- 没有图片的消息 \`content\` 仍是字符串——与改造前逐字节一致。
- 纯附件消息（没有文字）不产生空的文本段。

## 3. 缓存策略（本需求的核心）

铁律：**第 N 轮请求的 \`messages\` 必须是第 N-1 轮的前缀，逐字节相同。**

1. 附件字节只在用户消息落库那一刻解析一次，结果固化进 \`cuko_messages.sent_attachments\`；之后每轮重放只读它，不回看原文件。
2. 图片**不重编码**：固化的是哪份字节，每轮就发哪份字节。压缩只发生在固化时（见 4.2），之后永不重算。
3. part 顺序固定：文本段在前，图片按文件名序号追加，不用 \`readdir\` 顺序。
4. 合并规则固定（见 2），写进单测，以后不许改。
5. 普通文件只发句柄文本，不发字节；句柄文案里不许出现时间、随机 id、轮次。
6. 系统提示词仍在第一条 user 文本最前面，附件永远不插到它前面。
7. 文件缺失/损坏时给固定文案（清单里的 sha256 前缀），不许出现会变的字段。

历史图片**全量重发**，不做滑动窗口。参考 deepseek-harness：它也是每轮重发（\`packages/fs/tool-fs/README.zh.md\`「图像在之后每次请求中都会计费」），只把「请求字节」按附件 id + 变换版本缓存起来保证每轮一致；唯一会动历史的是「图片省略」——超过路由预算时把较早的图片**永久**替换成占位文本，换完就固定，不是每轮重新裁。

禁止的写法（会掉缓存）：

- 把附件清单写进系统提示词（每加一个附件，整段前缀全变）；
- 每轮重新生成缩略图 / 重新压缩；
- 消息里塞发送时间、随机 id、本轮序号；
- 「只保留最近 N 张图」的滑动窗口（裁点之后全废）。

## 4. 数据与存储

### 4.1 新列

\`cuko_messages.sent_attachments TEXT\`：\`SentAttachment[]\` 的 JSON，写入后不再修改。

\`\`\`ts
interface SentAttachment {
  filename: string;
  mimeType: string;
  path: string;      // 相对 <userData>/cuko-attachments
  bytes: number;
  sha256: string;    // 前 12 位
  normPath?: string; // 压缩后的相对路径
  normBytes?: number;
}
\`\`\`

迁移走 \`src/session/db.ts\` 的 \`ensureColumns\`，加一行 \`['sent_attachments', 'TEXT']\`。

### 4.2 图片规范化（压缩）

只在**落库时**做一次，结果写盘并记进清单：

- 触发条件：长边 > 2048 或原始字节 > 2 MB。
- 处理：\`nativeImage\` 缩到长边 2048、转 JPEG q85，写 \`<i>.norm.jpg\`。
- 小图、非图片、压缩失败：不处理，\`normPath\` 留空，发原图。
- 发出去的是 \`normPath ?? path\` 那一份，之后永不重算。

### 4.3 上限（失败路径优先）

- 单图原始字节 ≤ 20 MB；
- 单条消息图片 ≤ 6 张；
- 单条消息附件总量 ≤ 50 MB；
- 非图片文件不读字节，不设上限；
- 超限报错写清是哪一条、超了多少。

## 5. 降级与边界

- 模型能力：\`api_meta.inputModalities\` 明确含 \`image\` → 发图片；明确不含 → 发句柄；**未知 → 先发图片**，遇到 400 且报错含 image / unsupported → 自动降级成句柄重试一次，并把该行标记为已降级，之后不再试。
- 图片读不到（文件被删/损坏）→ 该张降级成句柄文本，其余照常。
- 清单 JSON 损坏 → 当没有附件，绝不抛错把整轮请求打挂。
- 从 Cuko 协议切过来的历史会话：切协议补齐原文时，一并给带附件的 user 行补清单。

## 6. 改动清单

| 文件 | 改动 |
| --- | --- |
| \`src/app/cuko-openai.ts\` | 新增 \`SentAttachment\` / \`ChatContentPart\` / \`ChatRequestMessage\`、\`parseStoredAttachmentMeta\` / \`parseSentAttachments\` / \`isImageAttachment\` / \`buildAttachmentHandleText\` / \`buildChatMessagesWithAttachments\`；\`buildChatMessages\` 改为复用 \`groupSentRows\`（输出不变） |
| \`src/app/cuko-runner.ts\` | 拆掉 \`prepareOpenAiUserTurn\` 的附件硬拒绝，改为解析+校验+压缩+写清单；\`streamOpenAiRound\` 改用 \`buildChatMessagesWithAttachments\`；\`logInput\` 只留文本与附件名；切协议补齐时补清单；\`tapRequestRaw\` 对图片 base64 脱敏 |
| \`src/app/cuko-attachments.ts\` | 新增：附件落盘路径、越权校验、压缩、上限 |
| \`src/app/ipc/cuko.ts\` | 读附件改用 \`readAttachmentBase64\` |
| \`src/session/db.ts\` | \`ensureColumns('cuko_messages', ...)\` 加 \`sent_attachments\` |
| \`src/ui/shell/scripts/pages/settings-cuko.tsx\` | 协议下拉补一句能力说明 |
| \`test/cuko-openai-attachments.test.js\` | 新增 |

## 7. 验证

- 单测：无附件时与原实现逐字节一致；同一输入两次 \`JSON.stringify\` 完全相同；图片段/句柄文本形状；读图失败降级；合并后 parts 顺序；坏数据不抛错。
- 真机：连发两轮，第二轮 \`usage.cache_read_tokens\` 应 ≈ 第一轮 \`total_tokens\`。
- 最硬：\`cuko:get-request-log-raw\` 取两次原始报文，比对 \`messages\` 前 N-1 条逐字节相同。
- 收尾：\`npm run typecheck\` / \`npm test\` / \`npm run lint\` / \`npm run compile\` 全绿，并真机 \`npm start\` 验证。

## 8. 后续（本版不做）

- 图片永久卸载（harness 的 image offload）：历史图片总字节超预算时，把较早的图片永久改写成句柄。数据模型已支持，本版不做。
- PDF/Word/Excel 文本抽取：让二进制文档的内容直接进上下文。
- 服务端文件上传（\`/v1/files\`）：需要接口支持，目前不做。

## 验收记录（2026-11-30）

- 单测：6 个文件 104 个用例全绿（新增 test/cuko-openai-attachments.test.js 19 个）。
- 真机（deepseek-flash，OpenAI 协议）：发一张 8.6 KB PNG，prompt_tokens 6362 → 7176（+814），图片 token 进了请求体。
- 下一轮 prompt_tokens 7483、cached_tokens 7296（97.5%），前缀缓存未被附件破坏。
- 改造前基线（11:09 两次请求）：prompt 6241 / 6362，图未进请求体（当时进程是 11:07 的旧构建）。
- 历史遗留：3721/3723 两条旧记录只有清单、没有 image_url，属旧构建产物，不回填。

## 上限按类型拆分（2026-11-30 追加）

原来的 10 MB 是单一闸门，图片和文档一视同仁。两者的成本模型不同：图片要压缩后内联进请求体，文档只发路径句柄——该卡它们的量级差着两个数量级。

| 类型 | 协议 | 上限 | 依据 |
| --- | --- | --- | --- |
| 图片 | 两种 | 20 MB | 压缩后发送体积很小，原图只需落盘 |
| 文档 | OpenAI | 200 MB | 只登记路径，字节既不进请求也不进 userData |
| 文档 | Cuko | 10 MB | 要 base64 内联发给 Provider，仍是硬约束 |

上限随协议变化，所以适配器改成工厂 createCukoAttachmentAdapter(getProtocol)，在 useExternalStoreRuntime 处用 useMemo 按当前 provider 的 protocol 实例化；send() 对 OpenAI 协议的非图片附件直接跳过读取。

验收：

- 产物 src/ui/cuko/built.html 含新的上限文案（旧写法写死 10MB），产物时间 2026-11-30 17:21:52
- 真机：39 023 328 B 的 zip 直接进输入框，sent_attachments 记为绝对路径，且在 userData 之外（未复制）
- 回归：6 个测试文件 106 用例全绿，typecheck 通过

