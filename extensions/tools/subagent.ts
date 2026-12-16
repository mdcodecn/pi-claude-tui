/**
 * subagent 工具的折叠块（pi-subagents 0.90+ 的接口）。
 *
 * subagent 由 pi-subagents 注册，同名 registerTool 抢不到它（宿主按「先注册者赢」
 * 收集工具），所以走 registerToolRenderer：整块由本文件接管，折叠态是一行总标题
 * 加每个子任务一行，展开态是每任务一段完整回放。行本身复用 builtins.ts 的折叠件，
 * 样式只有一份来源。
 *
 * 运行中也接管：流式快照（onUpdate 随 details 推来）里 results 每条带 progress
 * （status / currentTool / turnCount / durationMs）和 toolCalls 摘要，没有 messages；
 * 终态结果才有 messages 与 finalOutput。工作流的进展快照 results 还是空的，子任务
 * 在 workflowChildren.children 里；后台运行（async）只回 asyncId；管理/控制调用
 * （action=...）只回一段正文。这几种都折叠成同一套行，展开态按任务回放。
 * subagent 扩展自带的实时块不能直接用：它按定长砍头截断命令，一屏都是
 * `→ $ cd /Users/…/node_modules…`，几个任务共用一个开头，什么也看不出来。
 */

import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import {
	moreLines,
	SUBAGENT_ACTION,
	SUBAGENT_ASYNC,
	SUBAGENT_DETACHED,
	SUBAGENT_NO_OUTPUT,
	SUBAGENT_PAUSED,
	SUBAGENT_PENDING,
	SUBAGENT_STOPPED,
	SUBAGENT_WORKFLOW,
	subagentExitCode,
	subagentStepLabel,
	subagentSteps,
	subagentTasks,
	subagentTotalTurns,
	subagentTurns,
	TOOL_ERR_GENERIC,
	TOOL_LABEL_BASH,
	TOOL_LABEL_CODEMODE,
	TOOL_LABEL_LIST,
	TOOL_LABEL_MCP,
	TOOL_LABEL_READ,
	TOOL_LABEL_SEARCH,
	TOOL_LABEL_SUBAGENT,
	TOOL_LABEL_UPDATE,
	TOOL_LABEL_WRITE,
} from "../messages.js";
import { bold, fg, resolveThemePalette } from "../palette.js";
import {
	type CollapsedRow,
	claimedRows,
	collapsedRow,
	indentResultBody,
	type RenderContext,
	resultOwnsRow,
	shortPath,
	statusDot,
	summarizeText,
	toolBody,
	toolHeader,
	withResultLead,
} from "./builtins.js";
import {
	type CollapsedGroup,
	type CollapseKind,
	classifyToolCall,
	collapsedSummary,
	formatDuration,
} from "./collapse.js";
import { MAX_RENDER_LINES } from "./diff.js";
import { currentBlinkPhase, makeText } from "./grouping.js";

/** 流式快照里被宿主动过的任务文本（pi-subagents 的 PROMPT_REDACTED）。 */
const PROMPT_REDACTED = "[prompt redacted]";

/** 一次子工具调用：分类器认的参数对象，或流式预览给的纯文本。 */
interface ToolCall {
	name: string;
	args: unknown;
}

/** 运行中子任务的进展（details.progress 与 result.progress 同形）。 */
interface AgentProgress {
	status?: string;
	currentTool?: string;
	currentToolArgs?: string;
	recentTools?: { tool?: string; args?: string }[];
	turnCount?: number;
	durationMs?: number;
	error?: string;
}

/**
 * 单个子任务的结果行：终态与流式快照同形。新接口的状态在 progress.status 与
 * detached/stopped/interrupted/exitCode/success 上；旧会话（示例 subagent 扩展）
 * 的 status/stopReason/errorMessage/step 也留着读，只为回放旧记录不出错。
 */
interface ChildResult {
	index?: number;
	workflowKey?: string;
	agent?: string;
	task?: string;
	state?: string;
	success?: boolean;
	exitCode?: number;
	error?: string;
	errorMessage?: string;
	stopReason?: string;
	status?: string;
	step?: number;
	interrupted?: boolean;
	stopped?: boolean;
	detached?: boolean;
	detachedReason?: string;
	messages?: unknown[];
	toolCalls?: { text?: string; expandedText?: string }[];
	progress?: AgentProgress;
	usage?: { turns?: number };
	finalOutput?: string;
	outputState?: string;
	savedOutputPath?: string;
}

/** 工作流进展快照里的子任务（只有名字、状态与当前活动）。 */
interface WorkflowChild {
	childId?: string;
	agent?: string;
	state?: string;
	activity?: {
		currentTool?: string;
		durationMs?: number;
		turnCount?: number;
		toolCount?: number;
	};
}

/** details：跨扩展按形状读，字段都可能缺。 */
interface SubagentDetails {
	mode?: string;
	results?: unknown;
	workflowChildren?: { children?: unknown };
	asyncId?: string;
}

/** 宿主给 subagent 的入参（只读摘要需要的字段）。 */
interface SubagentParams {
	agent?: string;
	task?: string;
	tasks?: unknown[];
	chain?: unknown[];
	workflow?: unknown;
	action?: string;
	id?: string;
	options?: unknown;
}

function readParams(args: unknown): SubagentParams {
	return (typeof args === "object" && args !== null ? args : {}) as SubagentParams;
}

function readDetails(details: unknown): SubagentDetails | undefined {
	return typeof details === "object" && details !== null ? (details as SubagentDetails) : undefined;
}

function detailResults(details: SubagentDetails | undefined): ChildResult[] {
	if (!Array.isArray(details?.results)) return [];
	return details.results.filter((item): item is ChildResult => typeof item === "object" && item !== null);
}

/**
 * 工作流进展快照里 results 还是空的，子任务挂在 workflowChildren.children 上：
 * 折成 ChildResult 的形状，状态与当前动作各归各位，后续的折叠/展开共用一套。
 */
function workflowChildren(details: SubagentDetails | undefined): ChildResult[] {
	const list = details?.workflowChildren?.children;
	if (!Array.isArray(list)) return [];
	return list
		.filter((item): item is WorkflowChild => typeof item === "object" && item !== null)
		.map((child) => ({
			agent: child.agent,
			workflowKey: child.childId,
			state: child.state,
			progress: {
				status: child.state,
				currentTool: child.activity?.currentTool,
				durationMs: child.activity?.durationMs,
				turnCount: child.activity?.turnCount,
			},
			usage: { turns: child.activity?.turnCount },
		}));
}

/** pi-subagents 的状态字面量 → 行里用的四态加三种终态。 */
type ChildState = "pending" | "running" | "done" | "failed" | "paused" | "stopped" | "detached";

function stateFromLabel(label: string | undefined): ChildState | undefined {
	switch (label) {
		case "pending":
			return "pending";
		case "running":
			return "running";
		case "completed":
		case "complete":
			return "done";
		case "failed":
		case "rejected":
		case "aborted":
			return "failed";
		case "paused":
			return "paused";
		case "stopped":
			return "stopped";
		case "detached":
			return "detached";
	}
	return undefined;
}

/**
 * 子任务的归宿：终态标记（detached/stopped/interrupted）先认——它们成立时 exitCode
 * 与 progress.status 都不代表失败；再看 progress.status、工作流快照的 state、
 * exitCode/success，最后是旧会话的 status。
 */
function childState(result: ChildResult): ChildState {
	if (result.detached) return "detached";
	if (result.stopped) return "stopped";
	if (result.interrupted) return "paused";
	const progress = stateFromLabel(result.progress?.status);
	if (progress === "running" || progress === "pending") return progress;
	const named = stateFromLabel(result.state);
	if (named === "running" || named === "pending") return named;
	if (named === "paused" || named === "stopped" || named === "detached" || named === "failed") return named;
	if (named === "done") return "done";
	if (progress === "failed" || progress === "detached" || progress === "done") return progress;
	if (result.success === false) return "failed";
	if (result.success === true) return "done";
	if (typeof result.exitCode === "number") return result.exitCode === 0 ? "done" : "failed";
	return stateFromLabel(result.status) ?? "pending";
}

/** 失败原因：新接口在 error / progress.error，旧会话在 errorMessage / stopReason。 */
function childErrorText(result: ChildResult): string {
	for (const value of [result.error, result.progress?.error, result.errorMessage, result.stopReason]) {
		if (typeof value === "string" && value.trim() !== "") return value.trim();
	}
	if (typeof result.exitCode === "number" && result.exitCode !== 0) return subagentExitCode(result.exitCode);
	return "";
}

/** 转后台那行的尾巴：有原因就接上，没有只报状态。 */
function detachedLabel(result: ChildResult, summarized: boolean): string {
	const reason = typeof result.detachedReason === "string" ? result.detachedReason.trim() : "";
	if (!reason) return SUBAGENT_DETACHED;
	return `${SUBAGENT_DETACHED} · ${summarized ? summarizeText(reason, 60) : reason}`;
}

/**
 * 子任务那行的名字：工作流的子任务带 workflowKey，链式带步骤号（与展开态段头同形），
 * 其余就是 agent 名。
 */
function childName(result: ChildResult, mode: string | undefined): string {
	const agent = typeof result.agent === "string" ? result.agent : "";
	const key = typeof result.workflowKey === "string" ? result.workflowKey : "";
	if (key) return agent ? `${key} · ${agent}` : key;
	if (result.step !== undefined) return `${subagentStepLabel(result.step)} · ${agent}`;
	if (mode === "chain" && typeof result.index === "number") {
		const label = subagentStepLabel(result.index + 1);
		return agent ? `${label} · ${agent}` : label;
	}
	return agent;
}

/** 行首状态点：完成 ✓、失败 ✗、未开跑 ·，暂停/停止/转后台 ■，运行中跟标题行同一个闪烁节拍。 */
function childDot(state: ChildState, c: RenderContext, theme: Theme): string {
	if (state === "failed") return theme.fg("error", "✗");
	if (state === "done") return theme.fg("success", "✓");
	if (state === "pending") return theme.fg("muted", "·");
	if (state === "paused" || state === "stopped" || state === "detached") return theme.fg("warning", "■");
	return currentBlinkPhase(c.toolCallId) ? theme.fg("dim", "⏺") : " ";
}

/** 多行命令/任务压成单行，与折叠行同一口径。 */
function flatText(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

/**
 * 流式快照的 progress 里只有预览文本（currentToolArgs / recentTools[].args 都是一段
 * 字符串），按常见工具塞回它原来的参数名，classifyToolCall 才能照常认出命令/路径/模式。
 */
function callFromPreview(tool: string, preview: string | undefined): ToolCall {
	const text = preview ?? "";
	switch (tool) {
		case "bash":
			return { name: tool, args: { command: text } };
		case "read":
			return { name: tool, args: { path: text } };
		case "grep":
		case "find":
			return { name: tool, args: { pattern: text } };
		case "edit":
		case "write":
			return { name: tool, args: { path: text } };
		case "codemode":
			// 上游的预览串是 `code=<首行>`，剥掉字段名前缀才像真代码。
			return { name: tool, args: { code: text.startsWith("code=") ? text.slice(5) : text } };
		default:
			return { name: tool, args: text };
	}
}

/** 完整回放里声明的工具调用：只取助手消息上声明的名字与参数。 */
function messageToolCalls(result: ChildResult): ToolCall[] {
	const calls: ToolCall[] = [];
	for (const message of result.messages ?? []) {
		if (typeof message !== "object" || message === null) continue;
		const msg = message as { role?: string; content?: unknown };
		if (msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
		for (const part of msg.content) {
			if (typeof part !== "object" || part === null) continue;
			const p = part as { type?: string; name?: unknown; arguments?: unknown };
			if (p.type === "toolCall" && typeof p.name === "string") calls.push({ name: p.name, args: p.arguments });
		}
	}
	return calls;
}

/** 子任务用过的工具：完整回放优先读 messages，流式快照退回 progress 里的预览串。 */
function childToolCalls(result: ChildResult): ToolCall[] {
	const fromMessages = messageToolCalls(result);
	if (fromMessages.length > 0) return fromMessages;
	const progress = result.progress;
	const calls: ToolCall[] = [];
	for (const entry of progress?.recentTools ?? []) {
		if (typeof entry?.tool === "string" && entry.tool !== "") calls.push(callFromPreview(entry.tool, entry.args));
	}
	const current = progress?.currentTool;
	if (typeof current === "string" && current !== "") {
		const last = progress?.recentTools?.[progress.recentTools.length - 1];
		const duplicate = last?.tool === current && (last?.args ?? "") === (progress?.currentToolArgs ?? "");
		if (!duplicate) calls.push(callFromPreview(current, progress?.currentToolArgs));
	}
	return calls;
}

/**
 * 把单个子任务折成 collapsedSummary 认识的计数组。分类沿用 collapse.ts，所以「搜索/读取/
 * 列出/编辑/写入/脚本」的口径和主会话的分组行完全一致；未识别的工具名不计数，行尾的轮次会把它显出来。
 * 子 agent 的思考时长没进 details，thinkingMs 固定 0（摘要侧有 1 秒门槛，本来也不显示）。
 * 时态固定过去式：「在跑」由行首的闪烁状态点和行尾的当前动作说，不靠摘要再重复一遂。
 * failedCount 固定 0：子任务自己挂了什么由✗和错误原因承担，不再套一层「，N 条失败」。
 */
function childGroup(result: ChildResult): CollapsedGroup {
	const mcpServers: string[] = [];
	const counts = { search: 0, read: 0, list: 0, bash: 0, mcp: 0, edit: 0, write: 0, codemode: 0 };
	for (const call of childToolCalls(result)) {
		switch (classifyToolCall(call.name, call.args)?.kind) {
			case "search":
				counts.search += 1;
				break;
			case "read":
				counts.read += 1;
				break;
			case "list":
				counts.list += 1;
				break;
			case "bash":
				counts.bash += 1;
				break;
			case "edit":
				counts.edit += 1;
				break;
			case "write":
				counts.write += 1;
				break;
			case "codemode":
				counts.codemode += 1;
				break;
			case "mcp": {
				counts.mcp += 1;
				const server = classifyToolCall(call.name, call.args)?.server;
				if (server !== undefined && !mcpServers.includes(server)) mcpServers.push(server);
				break;
			}
		}
	}
	return {
		searchCount: counts.search,
		readCount: counts.read,
		listCount: counts.list,
		editCount: counts.edit,
		writeCount: counts.write,
		codemodeCount: counts.codemode,
		bashCount: counts.bash,
		mcpCallCount: counts.mcp,
		mcpServers,
		thinkingMs: 0,
		running: false,
		active: false,
		failedCount: 0,
	};
}

/** 括号里的摘要：管理/控制调用报 action（带上它操作的对象），工作流报「工作流」或
 * 资源名，并行/链式只报数量（没有单一 agent 名可说）；都没报时退回任务文本。
 */
function callSummary(args: unknown): string {
	const a = readParams(args);
	if (typeof a.action === "string" && a.action !== "") {
		const topic = (a.options as { topic?: unknown } | undefined)?.topic;
		const target =
			typeof a.id === "string" && a.id !== ""
				? a.id
				: typeof a.agent === "string" && a.agent !== ""
					? a.agent
					: typeof topic === "string"
						? topic
						: "";
		return target ? `${a.action} ${summarizeText(target, 40)}` : a.action;
	}
	if (a.workflow !== undefined) {
		const script = a.workflow === true || a.workflow === "true" ? "" : String(a.workflow ?? "").trim();
		return script ? `${SUBAGENT_WORKFLOW}：${summarizeText(script, 60)}` : SUBAGENT_WORKFLOW;
	}
	if (Array.isArray(a.chain) && a.chain.length > 0) return subagentSteps(a.chain.length);
	if (Array.isArray(a.tasks) && a.tasks.length > 0) return subagentTasks(a.tasks.length);
	if (typeof a.agent === "string" && a.agent !== "") return a.agent;
	return typeof a.task === "string" ? summarizeText(a.task) : "";
}

/** 单个子任务的轮次：终态在 usage.turns，流式快照在 progress.turnCount。 */
function resultTurns(result: ChildResult): number {
	const turns = result.usage?.turns ?? result.progress?.turnCount;
	return typeof turns === "number" && Number.isFinite(turns) ? turns : 0;
}

function totalTurns(results: ChildResult[]): number {
	let turns = 0;
	for (const result of results) turns += resultTurns(result);
	return turns;
}

/**
 * 子任务的墙钟时长：终态结果的每条子消息都带 epoch 时间戳，取传进来的那些任务的首尾差
 * （并行/链式传全量，自然是合并后的总跨度；只传一个就是它自己那笔）。流式快照没有
 * messages，退回 progress.durationMs（并行取最长的一笔）。不读宿主 ctx.durationMs——它只
 * 来自 tool_execution_end 事件、不进 session，恢复历史会话后时长就丢了。
 */
function elapsedMs(results: ChildResult[]): number | undefined {
	let first = Number.POSITIVE_INFINITY;
	let last = Number.NEGATIVE_INFINITY;
	for (const result of results) {
		for (const message of result.messages ?? []) {
			if (typeof message !== "object" || message === null) continue;
			const ts = (message as { timestamp?: unknown }).timestamp;
			if (typeof ts !== "number" || !Number.isFinite(ts)) continue;
			first = Math.min(first, ts);
			last = Math.max(last, ts);
		}
	}
	// 不足 1 秒不报：子进程光启动就不止 1 秒，多一个「0秒」尾巴只是噪声。
	if (Number.isFinite(first) && last - first >= 1_000) return last - first;
	let longest: number | undefined;
	for (const result of results) {
		const took = result.progress?.durationMs;
		if (typeof took !== "number" || !Number.isFinite(took)) continue;
		if (longest === undefined || took > longest) longest = took;
	}
	return longest !== undefined && longest >= 1_000 ? longest : undefined;
}

/** 子 agent 的最终输出：终态结果直接带 finalOutput，没有时读末条助手消息的 text 段。 */
function childFinalText(result: ChildResult): string {
	if (typeof result.finalOutput === "string" && result.finalOutput.trim() !== "") return result.finalOutput;
	const messages = result.messages ?? [];
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i] as { role?: string; content?: unknown };
		if (msg?.role !== "assistant" || !Array.isArray(msg.content)) continue;
		for (const part of msg.content) {
			if (typeof part !== "object" || part === null) continue;
			const p = part as { type?: string; text?: string };
			if (p.type === "text" && p.text) return p.text;
		}
	}
	return "";
}

/** 分类结果在子调用行上的标签：edit 跟独立 Edit 头说「更新」，其余与分组 glance 行同词。 */
function callLabel(kind: CollapseKind): string {
	switch (kind) {
		case "bash":
			return TOOL_LABEL_BASH;
		case "read":
			return TOOL_LABEL_READ;
		case "search":
			return TOOL_LABEL_SEARCH;
		case "list":
			return TOOL_LABEL_LIST;
		case "edit":
			return TOOL_LABEL_UPDATE;
		case "write":
			return TOOL_LABEL_WRITE;
		case "codemode":
			return TOOL_LABEL_CODEMODE;
		default:
			return TOOL_LABEL_MCP;
	}
}

/**
 * 子工具调用的 `执行(cd x && ls)` 形态：分类沿用 collapse.ts，标签与摘要对齐分组 glance 行；
 * 不认识的工具显原名 + 参数（或流式预览给的纯文本）。不截字符——展开块里的 Text 会按终端
 * 宽度折行，空间够就是全文；子任务行里它只取最后一条，由折叠件按列截。
 */
function childCallBody(call: ToolCall, theme: Theme, cwd: string): string {
	const cls = classifyToolCall(call.name, call.args);
	if (!cls) {
		const raw = typeof call.args === "string" ? call.args : JSON.stringify(call.args ?? {});
		return toolBody(call.name, flatText(raw), theme);
	}
	const label = callLabel(cls.kind);
	const server = cls.kind === "mcp" && cls.server ? `${cls.server}/` : "";
	const hint = cls.hint
		? cls.hint.kind === "path"
			? shortPath(cwd, cls.hint.value)
			: cls.hint.kind === "pattern"
				? `"${cls.hint.value}"`
				: cls.hint.value
		: "";
	return toolBody(label, server + flatText(hint), theme);
}

/** 展开块里的一行子工具调用：暗色 ⏺ + 上面的形态。 */
function childCallLine(call: ToolCall, theme: Theme, cwd: string): string {
	return `${theme.fg("dim", "⏺")} ${childCallBody(call, theme, cwd)}`;
}

/** 折叠行片段的统一拼接：空片段不进串，不会多出一个悬空的「 · 」。 */
function joinFrags(parts: string[], theme: Theme): string {
	return parts.filter((part) => part !== "").join(theme.fg("dim", " · "));
}

/** 运行中子任务的「正在干什么」：progress 的当前工具，或最近一条工具预览。 */
function childAction(result: ChildResult, theme: Theme, cwd: string): string {
	const progress = result.progress;
	let call: ToolCall | undefined;
	if (typeof progress?.currentTool === "string" && progress.currentTool !== "") {
		call = callFromPreview(progress.currentTool, progress.currentToolArgs);
	} else if (Array.isArray(progress?.recentTools) && progress.recentTools.length > 0) {
		const last = progress.recentTools[progress.recentTools.length - 1];
		if (typeof last?.tool === "string" && last.tool !== "") call = callFromPreview(last.tool, last.args);
	}
	// 旧会话的实时回放（示例扩展）：工具调用从子消息里取最后一条。
	if (!call) {
		const legacy = messageToolCalls(result);
		call = legacy[legacy.length - 1];
	}
	if (!call) return "";
	return `${theme.fg("muted", SUBAGENT_ACTION)} ${childCallBody(call, theme, cwd)}`;
}

/** 子任务行尾的账：轮次 · 时长，运行中挂当前动作，失败挂原因，未开跑挂「等待中」。 */
function childStats(result: ChildResult, c: RenderContext, theme: Theme): string {
	const state = childState(result);
	const turns = resultTurns(result);
	const took = elapsedMs([result]);
	const parts: string[] = [];
	if (turns > 0) parts.push(theme.fg("dim", subagentTurns(turns)));
	if (took !== undefined) parts.push(theme.fg("dim", formatDuration(took)));
	if (state === "pending") parts.push(theme.fg("muted", SUBAGENT_PENDING));
	if (state === "paused") parts.push(theme.fg("warning", SUBAGENT_PAUSED));
	if (state === "stopped") parts.push(theme.fg("warning", SUBAGENT_STOPPED));
	if (state === "detached") parts.push(theme.fg("warning", detachedLabel(result, true)));
	if (state === "running") parts.push(childAction(result, theme, c.cwd));
	if (state === "failed") {
		const detail = childErrorText(result);
		if (detail) parts.push(theme.fg("error", summarizeText(detail, 120)));
	}
	// 子任务正常结束却什么都没说：和上游一样标一下，免得当成有内容的完成。
	if (state === "done" && result.outputState === "absent") parts.push(theme.fg("warning", SUBAGENT_NO_OUTPUT));
	return joinFrags(parts, theme);
}

/**
 * 展开态结果体：多任务时每个子任务一段（与折叠行同一套状态图标），接着任务、
 * 子工具调用行与最终输出；输出封顶 MAX_RENDER_LINES 行，与内置工具展开同上限。
 * 末尾报总轮次与时长。宽度交给 Text 折行，这里不做任何定长截断。
 */
function expandedBody(results: ChildResult[], mode: string | undefined, c: RenderContext, theme: Theme): string {
	const cwd = c.cwd;
	const lines: string[] = [];
	for (const r of results) {
		const state = childState(r);
		if (lines.length > 0) lines.push("");
		if (results.length > 1) {
			const who = childName(r, mode);
			if (who.trim()) lines.push(`${childDot(state, c, theme)} ${theme.bold(who.trim())}`);
		}
		if (state === "failed") {
			const detail = childErrorText(r);
			if (detail) lines.push(theme.fg("error", detail));
		}
		if (state === "paused") lines.push(theme.fg("warning", SUBAGENT_PAUSED));
		if (state === "stopped") lines.push(theme.fg("warning", SUBAGENT_STOPPED));
		if (state === "detached") lines.push(theme.fg("warning", detachedLabel(r, false)));
		if (typeof r.task === "string" && r.task !== "" && r.task !== PROMPT_REDACTED) {
			lines.push(`${theme.fg("muted", "任务：")}${theme.fg("dim", flatText(r.task))}`);
		}
		const calls = childToolCalls(r);
		if (calls.length > 0) {
			for (const call of calls) lines.push(`  ${childCallLine(call, theme, cwd)}`);
		} else {
			// 流式快照里只有上游格式化的工具摘要（`$ cmd` / `read path` …），没有参数对象。
			for (const summary of r.toolCalls ?? []) {
				const text = typeof summary?.text === "string" ? summary.text.trim() : "";
				if (text) lines.push(`  ${theme.fg("dim", "⏺")} ${theme.fg("dim", text)}`);
			}
		}
		const out = childFinalText(r);
		if (out) {
			const body = out.replace(/\s+$/, "").split("\n");
			if (body.length > MAX_RENDER_LINES) {
				lines.push(
					body.slice(0, MAX_RENDER_LINES).join("\n"),
					theme.fg("dim", moreLines(body.length - MAX_RENDER_LINES)),
				);
			} else {
				lines.push(body.join("\n"));
			}
		} else if (typeof r.savedOutputPath === "string" && r.savedOutputPath !== "") {
			// 输出写到文件（file-only）：正文不在回放里，把落盘路径给出来。
			lines.push(`${theme.fg("muted", "输出：")}${shortPath(cwd, r.savedOutputPath)}`);
		}
	}
	const turns = totalTurns(results);
	const took = elapsedMs(results);
	const stats: string[] = [];
	if (turns > 0) stats.push(subagentTurns(turns));
	if (took !== undefined) stats.push(formatDuration(took));
	if (stats.length > 0) lines.push(theme.fg("dim", stats.join(" · ")));
	return lines.join("\n");
}

/** 「搜索了 1 个模式、执行了 40 条命令」：数字加粗，分类器全认不出时是空串。 */
function childCounts(result: ChildResult, theme: Theme): string {
	const palette = resolveThemePalette(theme);
	return collapsedSummary(
		childGroup(result),
		(count) => bold(String(count)),
		(text) => fg(palette.cc.error, text),
	);
}

/** 结果 content 里的 text 块拼接（无 details 的降级形态用）。 */
function contentText(result: unknown): string {
	const content = (result as { content?: Array<{ type: string; text?: string }> } | undefined)?.content;
	return Array.isArray(content)
		? content
				.filter((b) => b.type === "text")
				.map((b) => b.text ?? "")
				.join(" ")
		: "";
}

/**
 * 折叠块里的一条子任务行：缩进两格的状态点 + 名字 + 它自己那份计数 + 它自己那笔账。
 * 计数放括号里、账放行尾，与工具调用行同一形态，窄终端下砍括号不砍账。
 */
function childRow(result: ChildResult, mode: string | undefined, c: RenderContext, theme: Theme): CollapsedRow {
	return {
		dot: `  ${childDot(childState(result), c, theme)}`,
		label: theme.bold(childName(result, mode)),
		summary: theme.fg("dim", childCounts(result, theme)),
		tail: childStats(result, c, theme),
	};
}

/** 标题行：只报模式（几个任务 / 几步）和总量，谁在跑谁挂了看下面的子任务行。 */
function headerRow(results: ChildResult[], c: RenderContext, theme: Theme): CollapsedRow {
	const turns = totalTurns(results);
	const took = elapsedMs(results);
	const parts: string[] = [];
	if (turns > 0) parts.push(subagentTotalTurns(turns));
	if (took !== undefined) parts.push(formatDuration(took));
	return {
		dot: statusDot(c, theme),
		label: theme.bold(TOOL_LABEL_SUBAGENT),
		summary: callSummary(c.args),
		tail: parts.length > 0 ? theme.fg("dim", parts.join(" · ")) : "",
	};
}

/** 只有一个子任务：不拆块，仍是一行看完。 */
function singleRow(result: ChildResult, c: RenderContext, theme: Theme): Component {
	const counts = theme.fg("dim", childCounts(result, theme));
	const tail = joinFrags([counts, childStats(result, c, theme)], theme);
	return collapsedRow(c, theme, TOOL_LABEL_SUBAGENT, callSummary(c.args), tail);
}

export function registerSubagentRenderer(pi: ExtensionAPI): void {
	pi.registerToolRenderer((toolName, next) => {
		// 解析链里返回值就是最终渲染器，不调 next() 不会往下走：这里返回 undefined
		// 会让宿主给所有工具拿到空定义，全部退回默认展开渲染。
		if (toolName !== "subagent") return next();
		// 只剩一个兜底形态：无 details 又非错误的提前返回（形状未知），交回原渲染器。
		const base = next();

		return {
			// 折叠行要贴左缘，与内置工具的 self shell 对齐；宿主在渲染前只读一次
			// renderShell，不随 ctrl+o 变化，所以展开态也走 self。
			renderShell: "self",

			renderCall(args, theme, ctx) {
				const c = ctx as unknown as RenderContext;
				// 折叠态整块（标题行 + 每任务一行）归结果槽 → 调用头退让；展开态时
				// resultOwnsRow 恒假，调用槽固定画头，本体走结果槽。
				if (resultOwnsRow(c)) return makeText(c.lastComponent, "");
				return makeText(
					c.lastComponent,
					toolHeader(TOOL_LABEL_SUBAGENT, callSummary(args), theme, statusDot(c, theme)),
				);
			},

			renderResult(result, options, theme, ctx) {
				const c = ctx as unknown as RenderContext;
				const details = readDetails(result.details);
				const mode = typeof details?.mode === "string" ? details.mode : undefined;
				const results = detailResults(details);
				const children = results.length > 0 ? results : workflowChildren(details);
				// 展开态由本文件接管本体：与内置工具口径一致，不再吃宿主示例渲染器的
				// 定长字符截断。
				if (options.expanded) {
					// 展开体统一走 `⎿` 首行 + 侧边线续行，与其它工具的展开块同一形态。
					if (children.length > 0) {
						return makeText(
							c.lastComponent,
							withResultLead(theme, indentResultBody(expandedBody(children, mode, c, theme))),
						);
					}
					// 无 results（中断/报错那轮）：展开给全文。
					const text = contentText(result);
					return makeText(c.lastComponent, c.isError ? theme.fg("error", text || TOOL_ERR_GENERIC) : text);
				}
				if (children.length === 1) return singleRow(children[0], c, theme);
				if (children.length > 1) {
					return claimedRows(c, theme, [
						headerRow(children, c, theme),
						...children.map((child) => childRow(child, mode, c, theme)),
					]);
				}
				// 子进程刚起、details 还没第一次推上来：无账可报，标题行由调用槽画，这里不占第二行。
				if (options.isPartial) return makeText(c.lastComponent, "");
				// 没有 results 的报错（早退/预算不足）：错误原文压成尾巴，全文留给 ctrl+o。
				if (c.isError) {
					const text = contentText(result);
					const tail = theme.fg("error", summarizeText(text, 200) || TOOL_ERR_GENERIC);
					return collapsedRow(c, theme, TOOL_LABEL_SUBAGENT, callSummary(c.args), tail);
				}
				if (details) {
					// 没有 results 的其余形状：后台运行（asyncId）与管理/控制调用（action=...）。
					// 后台运行尾上带 run id，管理调用只报正文摘要。
					const content = contentText(result);
					const asyncId = typeof details.asyncId === "string" ? details.asyncId : "";
					const tail =
						mode !== "management" && asyncId !== ""
							? theme.fg("dim", `${SUBAGENT_ASYNC} · ${summarizeText(asyncId, 24)}`)
							: theme.fg("dim", summarizeText(content, 60));
					return collapsedRow(c, theme, TOOL_LABEL_SUBAGENT, callSummary(c.args), tail);
				}
				// 恢复时被中断/报错的那轮，宿主用合成文本冒充结果（无 details），这里仍折成一行：
				// 错误原文压成尾巴，ctrl+o 展开才看全；形状未知的非错误结果交回原渲染器。
				return base?.renderResult ? base.renderResult(result, options, theme, ctx) : makeText(c.lastComponent, "");
			},
		};
	});
}
