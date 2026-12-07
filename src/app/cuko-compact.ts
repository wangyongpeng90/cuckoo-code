/**
 * [261207-cuko-compact] Cuko OpenAI 协议：手动压缩的干跑预览。
 *
 * 只拼请求、只落盘：不写库、不发请求、不改会话状态。
 * 规则：保留窗口按 token 估算从尾部累加（默认 30%）；工具结果里最近 N 块 / 出错块 /
 * 含 edit-write-deleteFile 的块保留全文，其余换成带调用参数的占位提示；
 * 第一条 user 行承载系统提示词，永不进入压缩段。
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { parseToolCardParts } from "./cuko-openai.js";

export const DEFAULT_RETAIN_RATIO = 0.3;
export const DEFAULT_KEEP_RECENT_TOOL_BLOCKS = 3;
export const PREVIEW_DIR_NAME = ".cuko-compact";

export function isCjkCode(cp: number): boolean {
  return (
    (cp >= 0x3000 && cp <= 0x303f) ||
    (cp >= 0x3400 && cp <= 0x9fff) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xff00 && cp <= 0xffef)
  );
}

/** 粗略 token 估算：中文按 1 字 1 token，其余按 4 字符 1 token */
export function estimateTokens(text: string): number {
  const s = String(text || "");
  if (!s) return 0;
  let cjk = 0;
  for (const ch of s) {
    const cp = ch.codePointAt(0) || 0;
    if (isCjkCode(cp)) cjk += 1;
  }
  const rest = s.length - cjk;
  return Math.ceil(cjk + rest / 4);
}

export interface CompactRow {
  id: string;
  role: string;
  content: string;
  sent_role?: string | null;
  sent_text?: string | null;
}

export function sentRoleOf(value: unknown): "user" | "assistant" | null {
  if (value === "assistant") return "assistant";
  if (value === "user") return "user";
  return null;
}

/** 工具结果行：role=assistant，content 是全部为 tool-call 的 JSON 数组 */
export function isToolRow(row: CompactRow): boolean {
  if (!row) return false;
  if (String(row.role) !== "assistant") return false;
  return parseToolCardParts(String(row.content || "")) !== null;
}

const WRITE_CALL = /(^|[\s+.(])(edit|write|deleteFile)\s*\(/;

export function partTouchesWrite(part: any): boolean {
  const name = String((part && part.toolName) || "");
  if (WRITE_CALL.test(name)) return true;
  return WRITE_CALL.test(String((part && part.argsText) || ""));
}

export function partFailed(part: any): boolean {
  if (!part) return false;
  if (part.isError === true) return true;
  const text = typeof part.result === "string" ? part.result : "";
  return /\[exit code:\s*\d+\]/.test(text);
}

/** 从块代码里抽「函数名 + 第一个字符串参数」，最多 3 条，去重 */
export function partCallSummary(part: any): string {
  const code = String((part && part.argsText) || "");
  const out: string[] = [];
  const skip = new Set(["await", "if", "for", "while", "switch", "catch", "return", "log", "console"]);
  const re = /([A-Za-z_$][A-Za-z0-9_$.]*)\s*\(/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(code)) !== null && out.length < 3) {
    const name = m[1];
    if (skip.has(name)) continue;
    const rest = code.slice(m.index + m[0].length);
    let arg = "";
    const q = rest.match(/^\s*["']([^"'\n]{1,60})/);
    if (q) arg = q[1].trim();
    out.push(arg ? name + " " + arg : name);
  }
  const uniq = Array.from(new Set(out));
  if (uniq.length === 0) return String((part && part.toolName) || "cuckoo");
  return uniq.join("、");
}

export function placeholderFor(part: any): string {
  return "（工具结果已省略：" + partCallSummary(part) + "，需要时请重新调用）";
}

export type KeepReason = "recent" | "error" | "write" | "placeholder";

/** fromTail：从末尾数第几个工具块（1 = 最后一个） */
export function decideKeep(part: any, fromTail: number, keepRecent: number): KeepReason {
  if (keepRecent > 0 && fromTail <= keepRecent) return "recent";
  if (partFailed(part)) return "error";
  if (partTouchesWrite(part)) return "write";
  return "placeholder";
}

export function keepReasonLabel(reason: KeepReason): string {
  if (reason === "recent") return "最近工具块";
  if (reason === "error") return "执行出错";
  if (reason === "write") return "写操作";
  return "占位";
}

export interface ToolDecision {
  rowId: string;
  rowIndex: number;
  partIndex: number;
  index: number;
  name: string;
  summary: string;
  reason: KeepReason;
  chars: number;
}

export interface Unit {
  rowId: string;
  role: "user" | "assistant";
  text: string;
  isTool: boolean;
  tokens: number;
  protectedFirstUser: boolean;
}

export interface BuildUnitsResult {
  units: Unit[];
  decisions: ToolDecision[];
  totalToolBlocks: number;
}

function renderToolRow(row: CompactRow, decisions: ToolDecision[]): string {
  const parts = parseToolCardParts(String(row.content || "")) || [];
  const lines: string[] = [];
  parts.forEach((part: any, i: number) => {
    const d = decisions.find((x) => x.rowId === row.id && x.partIndex === i);
    const reason: KeepReason = d ? d.reason : "placeholder";
    const name = String((part && part.toolName) || "cuckoo");
    lines.push("[脚本 " + (i + 1) + "] " + name);
    if (d) lines.push("调用：" + d.summary);
    const code = String((part && part.argsText) || "").trim();
    if (code) {
      lines.push("代码：");
      for (const line of code.split(/\r?\n/)) lines.push("    " + line);
    }
    const result = typeof (part && part.result) === "string" ? part.result : "";
    if (reason === "placeholder") {
      lines.push("结果：" + placeholderFor(part));
    } else {
      lines.push("结果：");
      const text = result || "(无输出)";
      for (const line of text.split(/\r?\n/)) lines.push("    " + line);
    }
    lines.push("");
  });
  return lines.join("\n").trim();
}

export function buildUnits(rows: CompactRow[], keepRecent: number): BuildUnitsResult {
  const playable: CompactRow[] = [];
  for (const row of rows || []) {
    if (!row) continue;
    if (!sentRoleOf(row.sent_role)) continue;
    if (isToolRow(row)) {
      playable.push(row);
      continue;
    }
    if (String(row.sent_text || "") === "") continue;
    playable.push(row);
  }

  const counts = playable.map((row) => (isToolRow(row) ? (parseToolCardParts(String(row.content || "")) || []).length : 0));
  const totalToolBlocks = counts.reduce((s, n) => s + n, 0);

  const decisions: ToolDecision[] = [];
  let seen = 0;
  playable.forEach((row, rowIndex) => {
    if (!isToolRow(row)) return;
    const parts = parseToolCardParts(String(row.content || "")) || [];
    parts.forEach((part: any, partIndex: number) => {
      seen += 1;
      const fromTail = totalToolBlocks - seen + 1;
      const result = typeof part.result === "string" ? part.result : "";
      decisions.push({
        rowId: String(row.id),
        rowIndex,
        partIndex,
        index: seen,
        name: String(part.toolName || "cuckoo"),
        summary: partCallSummary(part),
        reason: decideKeep(part, fromTail, keepRecent),
        chars: result.length,
      });
    });
  });

  const units: Unit[] = [];
  let firstUserMarked = false;
  playable.forEach((row) => {
    const isTool = isToolRow(row);
    const role = sentRoleOf(row.sent_role) as "user" | "assistant";
    const text = isTool ? renderToolRow(row, decisions) : String(row.sent_text || "");
    const protectedFirstUser = !firstUserMarked && role === "user";
    if (role === "user") firstUserMarked = true;
    units.push({
      rowId: String(row.id),
      role,
      text,
      isTool,
      tokens: estimateTokens(text),
      protectedFirstUser,
    });
  });

  return { units, decisions, totalToolBlocks };
}

export function mergeByRole(items: Array<{ role: "user" | "assistant"; content: string }>): Array<{ role: "user" | "assistant"; content: string }> {
  const out: Array<{ role: "user" | "assistant"; content: string }> = [];
  for (const item of items) {
    if (!item || !item.content) continue;
    const last = out[out.length - 1];
    if (last && last.role === item.role) last.content = last.content + "\n\n" + item.content;
    else out.push({ role: item.role, content: item.content });
  }
  return out;
}

/** 从尾部往前累到 retainRatio 的比例，返回切点（切点及之后保留） */
export function selectSplit(units: Unit[], retainRatio: number): number {
  const total = units.reduce((s, u) => s + u.tokens, 0);
  const target = total * retainRatio;
  if (target <= 0) return units.length;
  let acc = 0;
  for (let i = units.length - 1; i >= 0; i--) {
    acc += units[i].tokens;
    if (acc >= target) return i;
  }
  return 0;
}

export function normalizeRatio(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_RETAIN_RATIO;
  if (n >= 0.95) return 0.95;
  return n;
}

export function normalizeKeep(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(n) || n < 0) return DEFAULT_KEEP_RECENT_TOOL_BLOCKS;
  return n;
}

export const COMPACT_INSTRUCTION = [
  "把上面这段对话压缩成一份中文摘要，供后续继续工作使用。",
  "",
  "要求：",
  "1. 只保留对后续工作有用的信息，删掉寒暄、重复和过程废话。",
  "2. 必须按下面八段输出，段标题原样保留；某段没有内容就写「无」。",
  "3. 文件路径、函数名、命令、报错原文要原样保留，不要改写或意译。",
  "4. 工具结果里被标记为「已省略」的，不要猜测其内容。",
  "5. 直接输出摘要正文，不要前言、不要包裹、不要解释你在做什么。",
  "",
  "## 核心诉求",
  "## 技术概念",
  "## 文件与代码",
  "## 错误与修复",
  "## 未完成",
  "## 当前进展",
  "## 下一步",
  "## 关键上下文",
].join("\n");

export interface BuildInput {
  sessionId: string;
  sessionTitle: string;
  projectDir: string;
  model: string;
  rows: CompactRow[];
  retainRatio?: unknown;
  keepRecentToolBlocks?: unknown;
  now?: Date;
}

export interface PreviewStats {
  totalRows: number;
  compactRows: number;
  retainedRows: number;
  compactTokens: number;
  retainedTokens: number;
  totalTokens: number;
  retainRatio: number;
  keepRecent: number;
  toolBlocks: number;
  keptToolBlocks: number;
  placeholderToolBlocks: number;
  protectedFirstUser: boolean;
  chars: number;
}

export interface PreviewResult {
  markdown: string;
  request: any;
  stats: PreviewStats;
}

function oneLine(text: string, max: number): string {
  const s = String(text || "").replace(/\s+/g, " ").trim();
  return s.length > max ? s.slice(0, max) + "…" : s;
}

export function buildPreview(input: BuildInput): PreviewResult {
  const ratio = normalizeRatio(input.retainRatio);
  const keepRecent = normalizeKeep(input.keepRecentToolBlocks);
  const built = buildUnits(input.rows || [], keepRecent);
  const units = built.units;
  const split = selectSplit(units, ratio);
  const protectedUnit = units.find((u) => u.protectedFirstUser);
  const head = units.slice(0, split).filter((u) => !u.protectedFirstUser);
  const tail = units.slice(split);
  const kept: Unit[] = [];
  if (protectedUnit && units.indexOf(protectedUnit) < split) kept.push(protectedUnit);
  kept.push(...tail);

  const messages = mergeByRole(kept.map((u) => ({ role: u.role, content: u.text })));
  messages.push({ role: "user", content: COMPACT_INSTRUCTION });
  const request = { model: input.model, stream: true, messages };

  const totalTokens = units.reduce((s, u) => s + u.tokens, 0);
  const compactTokens = head.reduce((s, u) => s + u.tokens, 0);
  const retainedTokens = totalTokens - compactTokens;
  const keptToolBlocks = built.decisions.filter((d) => d.reason !== "placeholder").length;
  const stats: PreviewStats = {
    totalRows: (input.rows || []).length,
    compactRows: head.length,
    retainedRows: kept.length,
    compactTokens,
    retainedTokens,
    totalTokens,
    retainRatio: ratio,
    keepRecent,
    toolBlocks: built.totalToolBlocks,
    keptToolBlocks,
    placeholderToolBlocks: built.totalToolBlocks - keptToolBlocks,
    protectedFirstUser: !!protectedUnit,
    chars: messages.reduce((s, m) => s + m.content.length, 0),
  };

  const lines: string[] = [];
  const stamp = stampOf(input.now || new Date());
  lines.push("# 压缩预览 " + stamp);
  lines.push("");
  lines.push("- 会话：" + (input.sessionTitle || input.sessionId));
  lines.push("- 会话 ID：" + input.sessionId);
  lines.push("- 项目：" + input.projectDir);
  lines.push("- 模型：" + input.model);
  lines.push("- 保留比例：" + Math.round(ratio * 100) + "%（最近 " + keepRecent + " 个工具块保留全文）");
  lines.push("");
  lines.push("## 统计");
  lines.push("");
  lines.push("- 将压缩：" + stats.compactRows + " 条 → 约 " + stats.compactTokens + " token");
  lines.push("- 保留窗口：" + stats.retainedRows + " 条 → 约 " + stats.retainedTokens + " token");
  lines.push("- 全量：" + stats.totalRows + " 条 / 约 " + stats.totalTokens + " token");
  lines.push("- 工具块：" + stats.toolBlocks + " 个，保留全文 " + stats.keptToolBlocks + " 个，占位 " + stats.placeholderToolBlocks + " 个");
  lines.push("- 请求大小：" + stats.chars + " 字符");
  lines.push("- 第一条 user 行（系统提示词）：" + (stats.protectedFirstUser ? "已保护，不压缩" : "无"));
  lines.push("");
  lines.push("## 工具块逐条判定");
  lines.push("");
  if (built.decisions.length === 0) lines.push("- （本会话没有工具块）");
  for (const d of built.decisions) {
    lines.push("- #" + d.index + " [" + keepReasonLabel(d.reason) + "] " + d.name + " " + oneLine(d.summary, 70) + "（" + d.chars + " 字符）");
  }
  lines.push("");
  lines.push("## 摘要指令（追加在最后一条 user 消息里）");
  lines.push("");
  for (const line of COMPACT_INSTRUCTION.split("\n")) lines.push(line);
  lines.push("");
  lines.push("## 将要发送的 messages（" + messages.length + " 条）");
  lines.push("");
  messages.forEach((m, i) => {
    const tokens = estimateTokens(m.content);
    lines.push("### #" + (i + 1) + " [" + m.role + "] " + tokens + " token / " + m.content.length + " 字符");
    lines.push("");
    for (const line of m.content.split(/\r?\n/)) lines.push("    " + line);
    lines.push("");
  });
  lines.push("## 保留窗口（本次不压缩）");
  lines.push("");
  for (const u of tail) lines.push("- " + u.role + (u.isTool ? "（工具）" : "") + "：" + oneLine(u.text, 90));
  lines.push("");

  return { markdown: lines.join("\n"), request, stats };
}

export function stampOf(date: Date): string {
  const p = (n: number) => (n < 10 ? "0" + n : String(n));
  return (
    date.getFullYear() +
    p(date.getMonth() + 1) +
    p(date.getDate()) +
    "-" +
    p(date.getHours()) +
    p(date.getMinutes()) +
    p(date.getSeconds())
  );
}

export function writePreviewFiles(projectDir: string, stamp: string, markdown: string, request: any): { mdPath: string; jsonPath: string } {
  const dir = path.join(projectDir, PREVIEW_DIR_NAME);
  fs.mkdirSync(dir, { recursive: true });
  const mdPath = path.join(dir, "preview-" + stamp + ".md");
  const jsonPath = path.join(dir, "preview-" + stamp + ".json");
  fs.writeFileSync(mdPath, markdown, "utf8");
  fs.writeFileSync(jsonPath, JSON.stringify(request, null, 2), "utf8");
  return { mdPath, jsonPath };
}
