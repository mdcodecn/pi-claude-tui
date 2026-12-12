/**
 * subagent 工具的折叠行。
 *
 * subagent 由别的扩展注册，同名 registerTool 抢不到它（宿主按「先注册者赢」
 * 收集工具），所以走 registerToolRenderer：跑完的调用换成 CC 的一行摘要，运行中
 * 整块交回原渲染器（一行看不出子 agent 正在干什么，实时进度只有它自己画得出）；
 * 展开态由本文件接管，与内置工具同一口径：中文标签、内容完整显示、不做定长
 * 字符截断。行本身复用 builtins.ts 的折叠件，样式只有一份来源。
 *
 * 子 agent 跑在 `pi --mode json -p` 子进程里，父进程只回收 message_end 事件，
 * 因此这里统计的是 details 里回放的子步骤，不是宿主实时执行的工具调用。
 */

import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import {
	moreLines,
	subagentSteps,
	subagentTasks,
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
	collapsedRow,
	type RenderContext,
	resultOwnsRow,
	shortPath,
	statusDot,
	summarizeText,
	toolHeader,
} from "./builtins.js";
import { type CollapsedGroup, classifyToolCall, collapsedSummary, formatDuration } from "./collapse.js";
import { MAX_RENDER_LINES } from "./diff.js";
import { makeText } from "./grouping.js";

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

/** 子 agent 里的工具调用：只取助手消息上声明的名字与参数。 */
function childToolCalls(result: ChildResult): { name: string; args: unknown }[] {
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
 * 把子步骤折成 collapsedSummary 认识的计数组。分类沿用 collapse.ts，所以「搜索/读取/
 * 列出」的口径和主会话的分组行完全一致；未识别的工具名不计数，轮次会把它显出来。
 * 子 agent 的思考时长没进 details，thinkingMs 固定 0（摘要侧有 1 秒门槛，本来也不显示）。
 */
function toCollapsedGroup(results: ChildResult[]): CollapsedGroup {
	const mcpServers: string[] = [];
	const counts = { search: 0, read: 0, list: 0, bash: 0, mcp: 0, failed: 0 };
	for (const result of results) {
		if (result.status === "failed" || result.status === "aborted") counts.failed += 1;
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
	}
	return {
		searchCount: counts.search,
		readCount: counts.read,
		listCount: counts.list,
		bashCount: counts.bash,
		mcpCallCount: counts.mcp,
		mcpServers,
		thinkingMs: 0,
		// 这一行只在子代理跑完后出现（运行中整块交回原渲染器），进行式尾巴永远走不到。
		running: false,
		active: false,
		failedCount: counts.failed,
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
 * 这轮子代理的墙钟时长：回放出来的每条子消息都带 epoch 时间戳，取所有任务的首尾差
 * （并行/链式因此自然是合并后的总跨度）。不读宿主 ctx.durationMs——它只来自
 * tool_execution_end 事件、不进 session，恢复历史会话后时长就丢了。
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
 * 子工具调用行：分类沿用 collapse.ts，标签与摘要形态对齐分组 glance 行；不认识的
 * 工具显原名 + 参数 JSON。不截字符——展开块里的 Text 会按终端宽度折行，空间够
 * 就是全文。
 */
function childCallLine(call: { name: string; args: unknown }, theme: Theme, cwd: string): string {
	const dot = theme.fg("dim", "⏺");
	const cls = classifyToolCall(call.name, call.args);
	if (!cls) return toolHeader(call.name, flatText(JSON.stringify(call.args ?? {})), theme, dot);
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
	return toolHeader(label, server + flatText(hint), theme, dot);
}

/**
 * 展开态结果体：多任务时每个子任务一段（✓/✗ 步骤头 + 失败原因），接着任务、
 * 子工具调用行与最终输出；输出封顶 MAX_RENDER_LINES 行，与内置工具展开同上限。
 * 末尾报总轮次与时长。宽度交给 Text 折行，这里不做任何定长截断。
 */
function expandedBody(results: ChildResult[], theme: Theme, cwd: string): string {
	const lines: string[] = [];
	for (const r of results) {
		const failed = r.status === "failed" || r.status === "aborted";
		if (lines.length > 0) lines.push("");
		if (results.length > 1) {
			const icon = failed ? theme.fg("error", "✗") : theme.fg("success", "✓");
			const who = r.step !== undefined ? `步骤 ${r.step} · ${r.agent ?? ""}` : (r.agent ?? "");
			if (who.trim()) lines.push(`${icon} ${theme.bold(who.trim())}`);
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

export function registerSubagentRenderer(pi: ExtensionAPI): void {
	pi.registerToolRenderer((toolName, next) => {
		// 解析链里返回值就是最终渲染器，不调 next() 不会往下走：这里返回 undefined
		// 会让宿主给所有工具拿到空定义，全部退回默认展开渲染。
		if (toolName !== "subagent") return next();
		// subagent 自己的渲染器：展开态与运行中原样交回。
		const base = next();

		return {
			// 折叠行要贴左缘，与内置工具的 self shell 对齐；宿主在渲染前读一次
			// renderShell，不随 ctrl+o 变化，所以展开态也走 self。
			renderShell: "self",

			renderCall(args, theme, ctx) {
				const c = ctx as unknown as RenderContext;
				// 运行中不接管这一行：交回原渲染器的实时块，跑完才折成了一行。
				if (c.isPartial) return base?.renderCall ? base.renderCall(args, theme, ctx) : makeText(c.lastComponent, "");
				// 折叠态且结果槽已认领这一行 → 退让；展开态时 resultOwnsRow 恒假，
				// 调用槽固定画头，本体走结果槽。
				if (resultOwnsRow(c)) return makeText(c.lastComponent, "");
				return makeText(
					c.lastComponent,
					toolHeader(TOOL_LABEL_SUBAGENT, callSummary(args), theme, statusDot(c, theme)),
				);
			},

			renderResult(result, options, theme, ctx) {
				const c = ctx as unknown as RenderContext;
				// 展开态由本文件接管本体：与内置工具口径一致，不再吃宿主示例渲染器的
				// 定长字符截断。
				if (options.expanded) {
					const results = readDetails(result.details);
					if (results) return makeText(c.lastComponent, expandedBody(results, theme, c.cwd));
					// 无 details（中断/报错那轮）：折叠行压成 200 码元，展开给全文。
					const text = contentText(result);
					return makeText(c.lastComponent, c.isError ? theme.fg("error", text || TOOL_ERR_GENERIC) : text);
				}
				if (!options.isPartial) {
					const results = readDetails(result.details);
					if (results) {
						const group = toCollapsedGroup(results);
						const palette = resolveThemePalette(theme);
						const summary = collapsedSummary(
							group,
							(count) => bold(String(count)),
							(text) => fg(palette.cc.error, text),
						);
						const turns = totalTurns(results);
						const took = elapsedMs(results);
						// 空片段不进拼接：子 agent 只干了分类器认不出的活（edit/write 等）时摘要就是空串，
						// 直接拼会多出一个悬空的「 · 」。
						const fragments: string[] = [];
						if (summary !== "") fragments.push(summary);
						if (turns > 0) fragments.push(subagentTurns(turns));
						if (took !== undefined) fragments.push(formatDuration(took));
						// 与落定的分组行同则：摘要整条转暗。
						const tail = theme.fg("dim", fragments.join(" · "));
						return collapsedRow(c, theme, TOOL_LABEL_SUBAGENT, callSummary(c.args), tail);
					}
					// 恢复时被中断/报错的那轮，宿主用合成文本冒充结果（无 details），并行/链式早退
					// 同理。交回原渲染器会碎成裸文本块，这里仍折成一行：错误原文压成尾巴，
					// ctrl+o 展开才看全。非错误的无 details 形态未知，不接管。
					if (c.isError) {
						const text = contentText(result);
						const tail = theme.fg("error", summarizeText(text, 200) || TOOL_ERR_GENERIC);
						return collapsedRow(c, theme, TOOL_LABEL_SUBAGENT, callSummary(c.args), tail);
					}
				}
				return base?.renderResult ? base.renderResult(result, options, theme, ctx) : makeText(c.lastComponent, "");
			},
		};
	});
}
