/**
 * lsp_diagnostics 工具的一行折叠。
 *
 * 该工具由 pi-lsp 扩展注册，同名 registerTool 抢不到它（宿主收集工具时先注册者赢），
 * 所以走 registerToolRenderer 只换渲染、不碰 execute，做法与 subagent.ts 一致。
 * 折叠态整条调用占一行 `⏺ 诊断(main.go)  2 错误 · 1 警告`，ctrl+o 才展开诊断正文，
 * 与内置工具同一口径。无诊断时整条隐去，折叠态不占一行（展开态仍可看正文）。行的
 * 拼法全部复用 builtins.ts 的折叠件，样式只有一份来源。
 *
 * 计数从结果文本里数，不去碰 LSP 连接：pi-lsp 把每条诊断固定渲染成
 * `path:line:col - <severity>: <source> <message> [code]`（_shared/output.ts
 * formatDiagnostic），`related:` 续行缩进两格，超过 20 条换成一句
 * `… N more diagnostics`。
 *
 * 同一扩展还会在 write/edit 后发一条 `pi-lsp-diagnostics` custom message，原本是
 * 标题加诊断正文的多行框。这里一并接管：折叠成同样的 `⏺ 诊断(文件)  2 错误` 一行，
 * ctrl+o 才展开正文。pi-lsp 先于本包加载，按「先注册者赢」它的 message renderer
 * 会生效，所以直接替换宿主的渲染器查询（ExtensionRunner 是公开导出，做法同
 * host-patches.ts），不改 pi-lsp 本身。
 */

import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { ExtensionRunner } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { Text, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { TOOL_EMPTY_DIAGNOSE, TOOL_ERR_GENERIC, TOOL_LABEL_DIAGNOSE, toolStatDiagnose } from "../messages.js";
import {
	attachEditDiagnostics,
	claimRow,
	collapsedRow,
	expandedStatBody,
	RESULT_INDENT,
	type RenderContext,
	resultOwnsRow,
	resultText,
	shortPath,
	statusDot,
	summaryPath,
	toolHeader,
	withResultLead,
} from "./builtins.js";
import { makeText } from "./grouping.js";

/** CC figures.ts: BLACK_CIRCLE = env.platform === 'darwin' ? '⏺' : '●'. */
const BLACK_CIRCLE = process.platform === "darwin" ? "⏺" : "●";

/** pi-lsp 所有诊断输出都以它开头；没有这句就不是诊断报告（无语言服务器、已取消）。 */
const DIAGNOSTICS_HEADER = "LSP diagnostics:";

/** 一条诊断的固定形态。行首不许空白，`related:` 续行因此天然被排除。 */
const DIAGNOSTIC_LINE_RE = /^.+?:\d+:\d+ - (error|warning|info|hint):/u;

/** 超过 20 条时的那句汇总，级别未知，单独计一笔。 */
const UNLISTED_RE = /^… (\d+) more diagnostics$/u;

interface DiagnosticCounts {
	error: number;
	warning: number;
	info: number;
	hint: number;
	/** pi-lsp 汇总掉、没逐条列出的诊断数。 */
	unlisted: number;
}

/** 逐行扫结果文本，按严重级别计数。 */
function countDiagnostics(text: string): DiagnosticCounts {
	const counts: DiagnosticCounts = { error: 0, warning: 0, info: 0, hint: 0, unlisted: 0 };
	for (const line of text.split("\n")) {
		if (line === "" || /^\s/u.test(line)) continue;
		const unlisted = UNLISTED_RE.exec(line);
		if (unlisted) {
			counts.unlisted += Number.parseInt(unlisted[1]!, 10);
			continue;
		}
		const severity = DIAGNOSTIC_LINE_RE.exec(line)?.[1] as keyof DiagnosticCounts | undefined;
		if (severity !== undefined && severity !== "unlisted") counts[severity] += 1;
	}
	return counts;
}

/** 各级计数全为 0。 */
function isCountEmpty(counts: DiagnosticCounts): boolean {
	return counts.error + counts.warning + counts.info + counts.hint + counts.unlisted === 0;
}

/** 诊断报告里一条问题都没有。带 `⚠️` 的文本（服务器报错、被跳过的文件）不算无问题。 */
function reportsNoIssues(text: string): boolean {
	if (!text.startsWith(DIAGNOSTICS_HEADER) || text.includes("⚠️")) return false;
	return isCountEmpty(countDiagnostics(text));
}

/** 有诊断时按最重的一级着色：报错着红，只剩警告着黄，其余（信息/提示/无）转暗。 */
function severityColor(counts: DiagnosticCounts): "error" | "warning" | "dim" {
	if (counts.error > 0) return "error";
	if (counts.warning > 0) return "warning";
	return "dim";
}

/**
 * 诊断摘要：折叠行的尾部与展开态的统计行共用一份，两处口径必须一致。
 * 非诊断报告、或计数为 0 但带 `⚠️` 的文本（服务器起不来、文件被跳过）没有计数可报，
 * 压成一行原样显出来，不能谎称“无诊断”。
 */
function diagnoseStat(text: string, theme: Theme): string {
	const counts = countDiagnostics(text);
	if (!text.startsWith(DIAGNOSTICS_HEADER) || (text.includes("⚠️") && isCountEmpty(counts))) {
		return theme.fg("warning", summarizeDiagText(text) || TOOL_ERR_GENERIC);
	}
	const sentence = toolStatDiagnose(counts, (count) => theme.bold(String(count)));
	if (sentence === "") return theme.fg("dim", TOOL_EMPTY_DIAGNOSE);
	return theme.fg(severityColor(counts), sentence);
}

/** 尾部一行不撑满整屏：与 subagent 的降级折叠同则，压到 200 码元；标题行不进尾巴。 */
function summarizeDiagText(text: string): string {
	const flat = text
		.split("\n")
		.filter((line) => line.trim() !== "" && line.trim() !== DIAGNOSTICS_HEADER)
		.join(" ")
		.replace(/\s+/g, " ")
		.trim();
	return flat.length > 200 ? `${flat.slice(0, 199)}…` : flat;
}

/**
 * pi-lsp 诊断通知的渲染：折叠态一行，ctrl+o 展开原始诊断正文。
 * 该消息只在一个文件有问题时发送（summary 必为诊断报告），所以状态点固定用错误色。
 */
function renderDiagnosticsMessage(
	message: { details?: unknown },
	options: { expanded: boolean },
	theme: Theme,
): Component {
	const details = (message.details ?? {}) as { path?: unknown; summary?: unknown; toolCallId?: unknown };
	const text = typeof details.summary === "string" ? details.summary : "";
	if (options.expanded) {
		const body = text.replace(/\n+$/u, "") || TOOL_EMPTY_DIAGNOSE;
		const lines = body
			.split("\n")
			.map((line) => `${RESULT_INDENT}${line}`)
			.join("\n");
		return new Text(theme.fg("toolOutput", lines), 0, 0);
	}
	const path = typeof details.path === "string" ? shortPath(process.cwd(), details.path) : "";
	// 空文本（宿主没带 summary）没有计数可报，只留头部，不谎称「出错」。
	const stat = text.trim() === "" ? "" : diagnoseStat(text, theme);
	// 折叠态并进触发它的那次编辑的尾（与编辑同一行），本条不再占行；没有对应
	// 编辑行（历史重放、别的会话）才退回自画一行。展开态上面已提前返回。
	const toolCallId = typeof details.toolCallId === "string" ? details.toolCallId : "";
	if (stat !== "" && toolCallId !== "" && attachEditDiagnostics(toolCallId, stat)) {
		return new Text("", 0, 0);
	}
	const header = toolHeader(TOOL_LABEL_DIAGNOSE, path, theme, theme.fg("error", BLACK_CIRCLE));
	return new MessageRow(stat === "" ? header : `${header}  ${stat}`);
}

/**
 * 折叠行组件：一行，按可用列截断，绝不折行。custom message 渲染器拿不到终端
 * 宽度，只能把宽度交给 render(width)。
 */
class MessageRow implements Component {
	constructor(private readonly text: string) {}

	render(width: number): string[] {
		const max = Math.max(1, Math.floor(width));
		return [visibleWidth(this.text) > max ? truncateToWidth(this.text, max, "…") : this.text];
	}

	invalidate(): void {}
}

/** pi-lsp 发诊断通知用的 customType。 */
const DIAGNOSTICS_MESSAGE_TYPE = "pi-lsp-diagnostics";

/**
 * 替换宿主对诊断通知的渲染器查询。pi-lsp 先加载、先注册，正常的
 * registerMessageRenderer 抢不过它；ExtensionRunner 是宿主公开导出，patch 原型
 * 方法与 host-patches.ts 同一做法，且用 Symbol 防重复。
 */
function installDiagnosticsMessageRenderer(): void {
	const proto = ExtensionRunner.prototype as unknown as {
		getMessageRenderer: (customType: string) => unknown;
		[key: symbol]: unknown;
	};
	const flag = Symbol.for("pi-claude-tui:lsp-diagnostics-message");
	if (proto[flag]) return;
	const original = proto.getMessageRenderer;
	proto.getMessageRenderer = function (this: unknown, customType: string) {
		if (customType === DIAGNOSTICS_MESSAGE_TYPE) return renderDiagnosticsMessage;
		return original.call(this, customType);
	};
	proto[flag] = true;
}

export function registerLspRenderer(pi: ExtensionAPI): void {
	installDiagnosticsMessageRenderer();

	pi.registerToolRenderer((toolName, next) => {
		if (toolName !== "lsp_diagnostics") return next();

		return {
			// 折叠行要贴左缘，与内置工具的 self shell 对齐；宿主在渲染前只读一次
			// renderShell，不随 ctrl+o 变化，所以展开态也走 self。
			renderShell: "self",

			renderCall(args, theme, ctx) {
				const c = ctx as unknown as RenderContext;
				// 折叠态这一行归结果槽（它带得上诊断计数），调用头让位成 0 行。
				if (resultOwnsRow(c)) return makeText(c.lastComponent, "");
				return makeText(
					c.lastComponent,
					toolHeader(TOOL_LABEL_DIAGNOSE, summaryPath(c, args), theme, statusDot(c, theme)),
				);
			},

			renderResult(result, { expanded, isPartial }, theme, ctx) {
				const c = ctx as unknown as RenderContext;
				const summary = summaryPath(c, c.args);
				const text = resultText(result);

				// 失败：报错原因压成尾巴，全文留给 ctrl+o（与 read 同则）。
				if (c.isError) {
					const msg = text || TOOL_ERR_GENERIC;
					return expanded
						? makeText(c.lastComponent, withResultLead(theme, theme.fg("error", msg)))
						: collapsedRow(c, theme, TOOL_LABEL_DIAGNOSE, summary, theme.fg("error", summarizeDiagText(msg)));
				}

				// 流式进行中：诊断是一次性返回的，折叠态不占第二行，状态点已经在闪。
				if (isPartial) {
					return expanded
						? makeText(c.lastComponent, withResultLead(theme, theme.fg("dim", text)))
						: makeText(c.lastComponent, "");
				}

				// 无诊断：折叠态整条不占屏幕。认领这一行让调用槽也退让，结果槽交回 0 行。
				if (!expanded && reportsNoIssues(text)) {
					claimRow(c, "lsp\u0000no-issues");
					return makeText(c.lastComponent, "");
				}

				const stat = diagnoseStat(text, theme);
				if (!expanded) return collapsedRow(c, theme, TOOL_LABEL_DIAGNOSE, summary, stat);
				return expandedStatBody(c, theme, `lsp\u0000${stat}`, stat, text.split("\n"));
			},
		};
	});
}
