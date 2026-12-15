/**
 * bg_wait 工具的一行折叠（pi-subagents 的后台等待工具）。
 *
 * bg_wait 由 pi-subagents 注册，同名 registerTool 抢不到它（宿主收集工具时先注册者赢），
 * 所以走 registerToolRenderer 只换渲染、不碰 execute，做法与 lsp.ts、subagent.ts 一致。
 * 折叠态一行 `⏺ 等待(abc123)  完成 2 个`；等待期间（isPartial）只有调用头一行，状态点
 * 闪烁，结果到达后由结果槽认领这一行。
 *
 * 结果 details 只有两本账：completions（这一轮等回来的后台运行）与 wait（超时仍有任务
 * 在跑，或让出去等主管/用户的输入）；被禁用、没有后台任务这类只回正文的，退回正文摘要。
 */

import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import {
	BG_WAIT_IDLE,
	BG_WAIT_TIMEOUT,
	BG_WAIT_YIELD_INPUT,
	BG_WAIT_YIELD_SUPERVISOR,
	bgWaitCompleted,
	bgWaitRemaining,
	TOOL_ERR_GENERIC,
	TOOL_LABEL_WAIT,
} from "../messages.js";
import {
	collapsedRow,
	indentResultBody,
	type RenderContext,
	resultOwnsRow,
	resultText,
	statusDot,
	summarizeText,
	toolHeader,
	withResultLead,
} from "./builtins.js";
import { makeText } from "./grouping.js";

/** 宿主给 bg_wait 的入参。 */
interface BgWaitParams {
	id?: string;
	all?: boolean;
	nonBlocking?: boolean;
}

/** 工具结果 details：等回来的运行（completions）与让出/超时（wait）。 */
interface BgWaitDetails {
	completions?: unknown;
	wait?: {
		reason?: string;
		timedOut?: boolean;
		activeRunIds?: unknown;
		activeProviderItems?: unknown;
	};
}

function readParams(args: unknown): BgWaitParams {
	return (typeof args === "object" && args !== null ? args : {}) as BgWaitParams;
}

function readDetails(details: unknown): BgWaitDetails {
	return (typeof details === "object" && details !== null ? details : {}) as BgWaitDetails;
}

/** 括号里的摘要：等指定 run 报 id，等全部报「全部」，都没指定就是等第一个完成的。 */
function waitSummary(args: unknown): string {
	const a = readParams(args);
	const target =
		typeof a.id === "string" && a.id !== "" ? summarizeText(a.id, 40) : a.all === true ? "全部" : "首个完成";
	return a.nonBlocking === true ? `${target} · 不等待` : target;
}

/**
 * 折叠行尾部的账：让出去等输入报「让出」，窗口到点报超时与仍在跑的数量，
 * 等回来了报完成数量，其余（没有后台任务等正文）退回结果正文的摘要。
 */
function waitTail(details: BgWaitDetails, content: string, theme: Theme): string {
	const wait = details.wait;
	if (wait) {
		const active = Array.isArray(wait.activeRunIds) ? wait.activeRunIds.length : 0;
		const providers = Array.isArray(wait.activeProviderItems) ? wait.activeProviderItems.length : 0;
		const remaining = active + providers;
		if (wait.reason === "window_elapsed") {
			const label = remaining > 0 ? `${BG_WAIT_TIMEOUT} · ${bgWaitRemaining(remaining)}` : BG_WAIT_TIMEOUT;
			return theme.fg("warning", label);
		}
		if (wait.reason === "supervisor_request") return theme.fg("dim", BG_WAIT_YIELD_SUPERVISOR);
		if (wait.reason === "user_input") return theme.fg("dim", BG_WAIT_YIELD_INPUT);
	}
	const completed = Array.isArray(details.completions) ? details.completions.length : 0;
	if (completed > 0) return theme.fg("dim", bgWaitCompleted(completed));
	return theme.fg("dim", summarizeText(content, 60) || BG_WAIT_IDLE);
}

export function registerBgWaitRenderer(pi: ExtensionAPI): void {
	pi.registerToolRenderer((toolName, next) => {
		// 解析链里返回值就是最终渲染器，不调 next() 不会往下走：非本工具必须交回。
		if (toolName !== "bg_wait") return next();

		return {
			// 折叠行要贴左缘，与内置工具的 self shell 对齐；宿主在渲染前只读一次
			// renderShell，不随 ctrl+o 变化，所以展开态也走 self。
			renderShell: "self",

			renderCall(args, theme, ctx) {
				const c = ctx as unknown as RenderContext;
				// 折叠态这一行归结果槽（它带得上等到了什么），调用头让位成 0 行。
				if (resultOwnsRow(c)) return makeText(c.lastComponent, "");
				return makeText(c.lastComponent, toolHeader(TOOL_LABEL_WAIT, waitSummary(args), theme, statusDot(c, theme)));
			},

			renderResult(result, { expanded, isPartial }, theme, ctx) {
				const c = ctx as unknown as RenderContext;
				const content = resultText(result);

				// 还在等：没有结果可画，状态点已经在闪。
				if (isPartial) return makeText(c.lastComponent, "");

				// 工具级失败（宿主设 isError）：错误压成尾巴，全文留给 ctrl+o。
				if (c.isError) {
					const tail = theme.fg("error", summarizeText(content, 200) || TOOL_ERR_GENERIC);
					if (!expanded) return collapsedRow(c, theme, TOOL_LABEL_WAIT, waitSummary(c.args), tail);
					return makeText(c.lastComponent, withResultLead(theme, tail));
				}

				const tail = waitTail(readDetails(result.details), content, theme);
				if (!expanded) return collapsedRow(c, theme, TOOL_LABEL_WAIT, waitSummary(c.args), tail);
				// 展开态给结果正文全文（等回来了哪些运行、为什么让出都在这）。
				return makeText(c.lastComponent, withResultLead(theme, indentResultBody(content || tail)));
			},
		};
	});
}
