/**
 * subagent 工具的折叠块。
 *
 * subagent 由别的扩展注册，同名 registerTool 抢不到它（宿主按「先注册者赢」
 * 收集工具），所以走 registerToolRenderer：整块由本文件接管，折叠态是一行总标题
 * 加每个子任务一行，展开态是每任务一段完整回放。行本身复用 builtins.ts 的折叠件，
 * 样式只有一份来源。
 *
 * 运行中也接管：子 agent 跑在 `pi --mode json -p` 子进程里，父进程每产出一条子消息
 * 就把每个任务的实时回放（status/messages/usage）通过 onUpdate 推给宿主，details 里
 * 有账可算。subagent 扩展自带的实时块不能直接用：它按定长砍头截断命令，一屏都是
 * `→ $ cd /Users/…/node_modules…`，几个任务共用一个开头，什么也看不出来。
 */

import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import {
	moreLines,
	SUBAGENT_ACTION,
	SUBAGENT_PENDING,
	subagentStepLabel,
	subagentSteps,
	subagentTasks,
	subagentTotalTurns,
	subagentTurns,
	TOOL_ERR_GENERIC,
	TOOL_LABEL_BASH,
	TOOL_LABEL_LIST,
	TOOL_LABEL_MCP,
	TOOL_LABEL_READ,
	TOOL_LABEL_SEARCH,
	TOOL_LABEL_SUBAGENT,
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
import { type CollapsedGroup, classifyToolCall, collapsedSummary, formatDuration } from "./collapse.js";
import { MAX_RENDER_LINES } from "./diff.js";
import { currentBlinkPhase, makeText } from "./grouping.js";

/** subagent 扩展塞进 details 的东西，跨扩展只能按形状读。 */
interface ChildResult {
	status?: string;
	messages?: unknown[];
	usage?: { turns?: number };
	agent?: string;
	task?: string;
	step?: number;
	stopReason?: string;
	errorMessage?: string;
}

interface SubagentParams {
	agent?: string;
	task?: string;
	tasks?: unknown[];
	chain?: unknown[];
}

/** 有完整回放才能算子步骤摘要；无 results 的错误结果（中断轮次/早退）走下面的降级折叠。 */
function readDetails(details: unknown): ChildResult[] | undefined {
	if (typeof details !== "object" || details === null) return undefined;
	const results = (details as { results?: unknown }).results;
	if (!Array.isArray(results) || results.length === 0) return undefined;
	return results as ChildResult[];
}

/** 子 agent 里的工具调用：只取助手消息上声明的名字与参数。 */ function childToolCalls(
	result: ChildResult,
): { name: string; args: unknown }[] {
	const calls: { name: string; args: unknown }[] = [];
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

/**
 * 把单个子任务折成 collapsedSummary 认识的计数组。分类沿用 collapse.ts，所以「搜索/读取/
 * 列出」的口径和主会话的分组行完全一致；未识别的工具名不计数，行尾的轮次会把它显出来。
 * 子 agent 的思考时长没进 details，thinkingMs 固定 0（摘要侧有 1 秒门槛，本来也不显示）。
 * 时态固定过去式：「在跑」由行首的闪烁状态点和行尾的当前动作说，不靠摘要再重复一遂。
 * failedCount 固定 0：子任务自己挂了什么由✗和错误原因承担，不再套一层「，N 条失败」。
 */
function childGroup(result: ChildResult): CollapsedGroup {
	const mcpServers: string[] = [];
	const counts = { search: 0, read: 0, list: 0, bash: 0, mcp: 0 };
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
		bashCount: counts.bash,
		mcpCallCount: counts.mcp,
		mcpServers,
		thinkingMs: 0,
		running: false,
		active: false,
		failedCount: 0,
	};
}

/**
 * 括号里的摘要：与 CC Task 同则，只报子代理名（任务文本一放进来就能把整行撑爆），
 * 并行/链式只报数量（没有单一 agent 名可说）；没报名字才退回任务文本。
 */
function callSummary(args: unknown): string {
	const a = (typeof args === "object" && args !== null ? args : {}) as SubagentParams;
	if (a.chain?.length) return subagentSteps(a.chain.length);
	if (a.tasks?.length) return subagentTasks(a.tasks.length);
	const agent = a.agent ?? "";
	if (agent) return agent;
	return a.task ? summarizeText(a.task) : "";
}

function totalTurns(results: ChildResult[]): number {
	let turns = 0;
	for (const result of results) turns += result.usage?.turns ?? 0;
	return turns;
}

/**
 * 子任务的墙钟时长：回放出来的每条子消息都带 epoch 时间戳，取传进来的那些任务的首尾差
 * （并行/链式传全量，自然是合并后的总跨度；只传一个就是它自己那笔）。不读宿主
 * ctx.durationMs——它只来自 tool_execution_end 事件、不进 session，恢复历史会话后时长就丢了。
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
	return Number.isFinite(first) && last - first >= 1_000 ? last - first : undefined;
}

/** 多行命令/任务压成单行，与折叠行同一口径。 */
function flatText(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

/** 子 agent 的最终输出：末条助手消息里第一个非空 text 段（宿主回放同口径）。 */
function childFinalText(result: ChildResult): string {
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

/**
 * 子工具调用的 `执行(cd x && ls)` 形态：分类沿用 collapse.ts，标签与摘要对齐分组 glance 行；
 * 不认识的工具显原名 + 参数 JSON。不截字符——展开块里的 Text 会按终端宽度折行，
 * 空间够就是全文；子任务行里它只取最后一条，由折叠件按列截。
 */
function childCallBody(call: { name: string; args: unknown }, theme: Theme, cwd: string): string {
	const cls = classifyToolCall(call.name, call.args);
	if (!cls) return toolBody(call.name, flatText(JSON.stringify(call.args ?? {})), theme);
	const label =
		cls.kind === "bash"
			? TOOL_LABEL_BASH
			: cls.kind === "read"
				? TOOL_LABEL_READ
				: cls.kind === "search"
					? TOOL_LABEL_SEARCH
					: cls.kind === "list"
						? TOOL_LABEL_LIST
						: TOOL_LABEL_MCP;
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
function childCallLine(call: { name: string; args: unknown }, theme: Theme, cwd: string): string {
	return `${theme.fg("dim", "⏺")} ${childCallBody(call, theme, cwd)}`;
}

/** 折叠行片段的统一拼接：空片段不进串，不会多出一个悬空的「 · 」。 */
function joinFrags(parts: string[], theme: Theme): string {
	return parts.filter((part) => part !== "").join(theme.fg("dim", " · "));
}

/**
 * 展开态结果体：多任务时每个子任务一段（与折叠行同一套状态图标），接着任务、
 * 子工具调用行与最终输出；输出封顶 MAX_RENDER_LINES 行，与内置工具展开同上限。
 * 末尾报总轮次与时长。宽度交给 Text 折行，这里不做任何定长截断。
 */
function expandedBody(results: ChildResult[], c: RenderContext, theme: Theme): string {
	const cwd = c.cwd;
	const lines: string[] = [];
	for (const r of results) {
		const state = childState(r);
		const failed = state === "failed";
		if (lines.length > 0) lines.push("");
		if (results.length > 1) {
			const who = childName(r);
			if (who.trim()) lines.push(`${childDot(state, c, theme)} ${theme.bold(who.trim())}`);
		}
		if (failed) {
			const detail = (r.errorMessage ?? r.stopReason ?? "").trim();
			if (detail) lines.push(theme.fg("error", detail));
		}
		if (r.task) lines.push(`${theme.fg("muted", "任务：")}${theme.fg("dim", flatText(r.task))}`);
		for (const call of childToolCalls(r)) lines.push(`  ${childCallLine(call, theme, cwd)}`);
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

/** 子任务的四种归宿（details 里 status 的集合）。 */
type ChildState = "pending" | "running" | "done" | "failed";

function childState(result: ChildResult): ChildState {
	if (result.status === "failed" || result.status === "aborted") return "failed";
	if (result.status === "completed") return "done";
	if (result.status === "running") return "running";
	return "pending";
}

/** 子任务那行的名字：链式带步骤号（与展开态段头同形），其余就是 agent 名。 */
function childName(result: ChildResult): string {
	const agent = result.agent ?? "";
	return result.step !== undefined ? `${subagentStepLabel(result.step)} · ${agent}` : agent;
}

/** 行首状态点：完成 ✓、失败 ✗、还没开跑 · ，进行中跟标题行同一个闪烁节拍。 */
function childDot(state: ChildState, c: RenderContext, theme: Theme): string {
	if (state === "failed") return theme.fg("error", "✗");
	if (state === "done") return theme.fg("success", "✓");
	if (state === "pending") return theme.fg("muted", "·");
	return currentBlinkPhase(c.toolCallId) ? theme.fg("dim", "⏺") : " ";
}

/**
 * 运行中那一行的「正在干什么」：该子任务回放出来的最后一条工具调用。details 是子进程
 * 每产出一条子消息就推一次的实时快照，所以这一截比定长砍头的命令串有用。
 */
function childAction(result: ChildResult, theme: Theme, cwd: string): string {
	const calls = childToolCalls(result);
	const last = calls[calls.length - 1];
	if (!last) return "";
	return `${theme.fg("muted", SUBAGENT_ACTION)} ${childCallBody(last, theme, cwd)}`;
}

/** 子任务行尾的账：轮次 · 时长，运行中挂当前动作，失败挂原因，没开跑挂「等待中」。 */
function childStats(result: ChildResult, c: RenderContext, theme: Theme): string {
	const state = childState(result);
	const turns = result.usage?.turns ?? 0;
	const took = elapsedMs([result]);
	const parts: string[] = [];
	if (turns > 0) parts.push(theme.fg("dim", subagentTurns(turns)));
	if (took !== undefined) parts.push(theme.fg("dim", formatDuration(took)));
	if (state === "pending") parts.push(theme.fg("muted", SUBAGENT_PENDING));
	if (state === "running") parts.push(childAction(result, theme, c.cwd));
	if (state === "failed") {
		const detail = (result.errorMessage ?? result.stopReason ?? "").trim();
		if (detail) parts.push(theme.fg("error", summarizeText(detail, 120)));
	}
	return joinFrags(parts, theme);
}

/**
 * 折叠块里的一条子任务行：缩进两格的状态点 + 名字 + 它自己那份计数 + 它自己那笔账。
 * 计数放括号里、账放行尾，与工具调用行同一形态，窄终端下砍括号不砍账。
 */
function childRow(result: ChildResult, c: RenderContext, theme: Theme): CollapsedRow {
	return {
		dot: `  ${childDot(childState(result), c, theme)}`,
		label: theme.bold(childName(result)),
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
			// 折叠行要贴左缘，与内置工具的 self shell 对齐；宿主在渲染前读一次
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
				const results = readDetails(result.details);
				// 展开态由本文件接管本体：与内置工具口径一致，不再吃宿主示例渲染器的
				// 定长字符截断。
				if (options.expanded) {
					// 展开体统一走 `⎿` 首行 + 侧边线续行，与其它工具的展开块同一形态。
					if (results) {
						return makeText(c.lastComponent, withResultLead(theme, indentResultBody(expandedBody(results, c, theme))));
					}
					// 无 details（中断/报错那轮）：折叠行压成 200 码元，展开给全文。
					const text = contentText(result);
					return makeText(c.lastComponent, c.isError ? theme.fg("error", text || TOOL_ERR_GENERIC) : text);
				}
				if (results) {
					// 一个子任务一行：各算各的账。原先全挤在一行，看不出谁在跑、谁挂了什么。
					if (results.length === 1) return singleRow(results[0], c, theme);
					return claimedRows(c, theme, [
						headerRow(results, c, theme),
						...results.map((child) => childRow(child, c, theme)),
					]);
				}
				// 子进程刚起、details 还没第一次推上来：无账可报，标题行由调用槽画，这里不占第二行。
				if (options.isPartial) return makeText(c.lastComponent, "");
				// 恢复时被中断/报错的那轮，宿主用合成文本冒充结果（无 details），并行/链式早退
				// 同理。交回原渲染器会碎成裸文本块，这里仍折成一行：错误原文压成尾巴，
				// ctrl+o 展开才看全。
				if (c.isError) {
					const text = contentText(result);
					const tail = theme.fg("error", summarizeText(text, 200) || TOOL_ERR_GENERIC);
					return collapsedRow(c, theme, TOOL_LABEL_SUBAGENT, callSummary(c.args), tail);
				}
				return base?.renderResult ? base.renderResult(result, options, theme, ctx) : makeText(c.lastComponent, "");
			},
		};
	});
}
