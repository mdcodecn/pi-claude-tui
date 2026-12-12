/**
 * subagent 工具的折叠行。
 *
 * subagent 由别的扩展注册，同名 registerTool 抢不到它（宿主按「先注册者赢」
 * 收集工具），所以走 registerToolRenderer：跑完的调用换成 CC 的一行摘要，运行中与
 * 展开态整块交回原渲染器——一行看不出子 agent 正在干什么，实时进度只有它自己画得出。
 * 行本身复用 builtins.ts 的折叠件，样式只有一份来源。
 *
 * 子 agent 跑在 `pi --mode json -p` 子进程里，父进程只回收 message_end 事件，
 * 因此这里统计的是 details 里回放的子步骤，不是宿主实时执行的工具调用。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { subagentSteps, subagentTasks, subagentTurns, TOOL_ERR_GENERIC, TOOL_LABEL_SUBAGENT } from "../messages.js";
import { bold, fg, resolveThemePalette } from "../palette.js";
import { collapsedRow, type RenderContext, resultOwnsRow, statusDot, summarizeText, toolHeader } from "./builtins.js";
import { type CollapsedGroup, classifyToolCall, collapsedSummary, formatDuration } from "./collapse.js";
import { makeText } from "./grouping.js";

/** subagent 扩展塞进 details 的东西，跨扩展只能按形状读。 */
interface ChildResult {
	status?: string;
	messages?: unknown[];
	usage?: { turns?: number };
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
				if (c.expanded || c.isPartial)
					return base?.renderCall ? base.renderCall(args, theme, ctx) : makeText(c.lastComponent, "");
				// 结果槽已认领这一行 → 调用槽退让，否则同一次调用画两行。
				if (resultOwnsRow(c)) return makeText(c.lastComponent, "");
				return makeText(
					c.lastComponent,
					toolHeader(TOOL_LABEL_SUBAGENT, callSummary(args), theme, statusDot(c, theme)),
				);
			},

			renderResult(result, options, theme, ctx) {
				const c = ctx as unknown as RenderContext;
				if (!options.expanded && !options.isPartial) {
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
						const text =
							(result.content as Array<{ type: string; text?: string }> | undefined)
								?.filter((b) => b.type === "text")
								.map((b) => b.text ?? "")
								.join(" ") ?? "";
						const tail = theme.fg("error", summarizeText(text, 200) || TOOL_ERR_GENERIC);
						return collapsedRow(c, theme, TOOL_LABEL_SUBAGENT, callSummary(c.args), tail);
					}
				}
				return base?.renderResult ? base.renderResult(result, options, theme, ctx) : makeText(c.lastComponent, "");
			},
		};
	});
}
