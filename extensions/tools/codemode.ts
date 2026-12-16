/**
 * codemode 工具的一行折叠。
 *
 * codemode 由 pi 的内置扩展注册，同名 registerTool 抢不到它（宿主收集工具时先注册者赢），
 * 所以走 registerToolRenderer 只换渲染、不碰 execute，做法与 lsp.ts、subagent.ts 一致。
 * 折叠态整条调用只占一行 `⏺ 脚本(首行摘要)  3 次调用 · 24 行输出`，贴着左缘、绝不折行；
 * ctrl+o 展开才显示脚本全文、每条嵌套调用（状态、时长、成本、报错）与输出正文。样式的
 * 拼法全部复用 builtins.ts 的折叠件，只有一份来源。
 *
 * 摘要优先取脚本的第一条注释（`// @options:` 行除外），没有注释就取第一行非空代码；
 * 尾巴的计数从结果里数：嵌套调用数来自 details.calls，输出行数来自去掉
 * `Script completed\nWall time …\nOutput:\n` 头之后的文本。
 */

import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import {
	moreLines,
	TOOL_ERR_GENERIC,
	TOOL_LABEL_BASH,
	TOOL_LABEL_CODEMODE,
	TOOL_LABEL_LIST,
	TOOL_LABEL_MCP,
	TOOL_LABEL_READ,
	TOOL_LABEL_SEARCH,
	TOOL_LABEL_UPDATE,
	TOOL_LABEL_WRITE,
	TOOL_NO_OUTPUT,
	TOOL_PROGRESS_CODEMODE,
	toolStatCodemode,
} from "../messages.js";
import {
	collapsedRow,
	expandedStatBody,
	type GroupMember,
	groupCallComponent,
	groupResultComponent,
	RESULT_INDENT,
	type RenderContext,
	registerGroupMemberPreviewer,
	resultOwnsRow,
	shortPath,
	statusDot,
	summarizeText,
	toolBody,
	toolHeader,
} from "./builtins.js";
import { type CollapseKind, classifyToolCall, codemodeSummary } from "./collapse.js";
import { makeText } from "./grouping.js";

/** 宿主给 codemode 的入参：模型写的 JavaScript 源码。 */
interface CodemodeParams {
	code?: string;
}

/** details.calls 里的一条嵌套工具调用，跨扩展只能按形状读。 */
interface NestedCall {
	name?: string;
	/** 紧凑 JSON 的参数字符串，宿主为显示截断过，可能不是合法 JSON。 */
	args?: string;
	status?: string;
	durationMs?: number;
	error?: string;
	cost?: number;
}

/** codemode 结果的固定头；有的地方叫它 Script completed，失败时是 Script failed。 */
const SCRIPT_HEADER_RE = /^Script (?:completed|failed)\nWall time [\d.]+ seconds\nOutput:\n$/u;

/** 展开态里一条嵌套调用的参数最多显多少列，与宿主内置渲染器同一档。 */
const NESTED_ARGS_COLUMNS = 80;

function scriptCode(args: unknown): string {
	const code = (args as CodemodeParams | undefined)?.code;
	return typeof code === "string" ? code : "";
}

function readCalls(details: unknown): NestedCall[] {
	if (typeof details !== "object" || details === null) return [];
	const calls = (details as { calls?: unknown }).calls;
	if (!Array.isArray(calls)) return [];
	return calls.filter((call): call is NestedCall => typeof call === "object" && call !== null);
}

/** 结果正文：去掉固定头之后的文本块。图片段没有文本可显，不参与拼接。 */
function outputText(result: unknown): string {
	const content = (result as { content?: Array<{ type?: string; text?: string }> } | undefined)?.content;
	if (!Array.isArray(content)) return "";
	const first = content[0];
	const rest = first?.type === "text" && SCRIPT_HEADER_RE.test(first.text ?? "") ? content.slice(1) : content;
	return rest
		.filter((block) => block.type === "text")
		.map((block) => block.text ?? "")
		.join("\n")
		.trim();
}

/** 输出行数：与 bash 同则，只数非空行——纯空行的脚本输出不该报「1 行输出」。 */
function countOutputLines(text: string): number {
	let count = 0;
	for (const line of text.split("\n")) {
		if (line.trim() !== "") count += 1;
	}
	return count;
}

/** 失败原因：结果尾巴上挂的是 `Script error:` 之后那句，没有就退回全文。 */
function errorDetail(output: string): string {
	const marker = "Script error:";
	const index = output.lastIndexOf(marker);
	const detail = (index >= 0 ? output.slice(index + marker.length) : output).trim();
	return summarizeText(detail, 120) || TOOL_ERR_GENERIC;
}

/** 嵌套调用的时长：毫秒级照写，超过 1 秒保留一位小数，折叠块里比「0秒」有用。 */
function callDuration(ms: number | undefined): string {
	if (ms === undefined || !Number.isFinite(ms) || ms < 0) return "";
	return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}

/** 模型调用的成本：分以上的金额两位小数，亚分保留两位有效数字。 */
function callCost(cost: number): string {
	return `$${cost >= 0.01 ? cost.toFixed(2) : cost.toPrecision(2)}`;
}

/** 嵌套调用的四种状态图标，与宿主内置 codemode 渲染器同一形态。 */
function callStatusIcon(status: string | undefined, theme: Theme): string {
	switch (status) {
		case "running":
			return theme.fg("warning", "…");
		case "ok":
			return theme.fg("success", "✓");
		case "error":
			return theme.fg("error", "✗");
		case "cancelled":
			return theme.fg("muted", "⊘");
		default:
			return theme.fg("muted", "·");
	}
}

function kindLabel(kind: CollapseKind): string {
	switch (kind) {
		case "bash":
			return TOOL_LABEL_BASH;
		case "read":
			return TOOL_LABEL_READ;
		case "search":
			return TOOL_LABEL_SEARCH;
		case "list":
			return TOOL_LABEL_LIST;
		case "mcp":
			return TOOL_LABEL_MCP;
		case "edit":
			// 与子代理回放的 callLabel 同口径：edit 说工具头的「更新」。
			return TOOL_LABEL_UPDATE;
		case "write":
			return TOOL_LABEL_WRITE;
		case "codemode":
			return TOOL_LABEL_CODEMODE;
	}
}

/** 宿主的参数串是显示用的紧凑 JSON，被截断过；解析不出来就按原串显示。 */
function parseArgs(raw: string): Record<string, unknown> | undefined {
	if (raw.trim() === "") return undefined;
	try {
		const value = JSON.parse(raw);
		return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
	} catch {
		return undefined;
	}
}

/**
 * 嵌套调用的 `读取(src/a.ts)` 形态：分类沿用 collapse.ts，标签与分组 glance 行一致；
 * 认不出的工具显原名 + 参数串。参数用 classifyToolCall 给出的 hint（路径转短路径）。
 */
function nestedCallBody(call: NestedCall, theme: Theme, cwd: string): string {
	const raw = call.args ?? "";
	const name = call.name ?? "?";
	const parsed = parseArgs(raw);
	const cls = parsed === undefined ? undefined : classifyToolCall(name, parsed);
	if (cls === undefined) return toolBody(name, summarizeText(raw, NESTED_ARGS_COLUMNS), theme);
	const hint = cls.hint
		? cls.hint.kind === "path"
			? shortPath(cwd, cls.hint.value)
			: cls.hint.kind === "pattern"
				? `"${cls.hint.value}"`
				: cls.hint.value
		: "";
	const server = cls.kind === "mcp" && cls.server ? `${cls.server}/` : "";
	return toolBody(kindLabel(cls.kind), server + hint, theme);
}

/** 展开态里的一条嵌套调用：状态图标 + 工具形态 + 时长/成本，失败挂原因。 */
function nestedCallLine(call: NestedCall, theme: Theme, cwd: string): string {
	const icon = callStatusIcon(call.status, theme);
	const body = nestedCallBody(call, theme, cwd);
	const tail: string[] = [];
	const took = callDuration(call.durationMs);
	if (took) tail.push(theme.fg("dim", took));
	if (call.cost !== undefined && Number.isFinite(call.cost) && call.cost > 0) {
		tail.push(theme.fg("dim", callCost(call.cost)));
	}
	if (call.error) tail.push(theme.fg("error", summarizeText(call.error, 120)));
	return tail.length > 0 ? `${icon} ${body}  ${tail.join(" ")}` : `${icon} ${body}`;
}

/** 折叠行与展开态共用的结果摘要，两处口径必须一致。 */
function rowStat(calls: NestedCall[], output: string, theme: Theme): string {
	const stat = toolStatCodemode({ calls: calls.length, lines: countOutputLines(output) }, (count) =>
		theme.bold(String(count)),
	);
	return stat === "" ? theme.fg("dim", TOOL_NO_OUTPUT) : theme.fg("dim", stat);
}

/**
 * 展开态的结果体：每条嵌套调用一行，空一行后接输出正文（失败整段染红）。
 * 正文自带着色，所以 expandedStatBody 用恒等 styleLine，不再统一压暗。
 */
function expandedLines(calls: NestedCall[], output: string, failed: boolean, theme: Theme, cwd: string): string[] {
	const lines = calls.map((call) => nestedCallLine(call, theme, cwd));
	const color = failed ? "error" : "toolOutput";
	const body = output === "" ? [] : output.split("\n").map((line) => theme.fg(color, line));
	if (lines.length > 0 && body.length > 0) lines.push("");
	return [...lines, ...body];
}

/** 展开态调用槽：头部一行；ctrl+o 后再接脚本全文（侧边线 + 暗色）。 */
function callBody(code: string, theme: Theme, expanded: boolean, header: string): string {
	if (!expanded) return header;
	const script = code.replace(/\r/g, "").trim();
	if (script === "") return header;
	const lines = script.split("\n").map((line) => `${RESULT_INDENT}${theme.fg("dim", line)}`);
	return [header, ...lines].join("\n");
}

/**
 * 展开组里的脚本成员：统计行 + 嵌套调用行 + 输出正文，与独立展开态同一套拼法
 * （expandedLines），总行数按 rows 封顶。codemode 不在 builtins 内，从这里登记进组预览。
 */
function codemodeMemberPreview(m: GroupMember, theme: Theme, rows: number, cwd: string): string {
	const calls = readCalls((m.result as { details?: unknown } | undefined)?.details);
	const output = outputText(m.result);
	const failed = m.status === "error";
	const lines = [
		failed ? theme.fg("error", errorDetail(output)) : rowStat(calls, output, theme),
		...expandedLines(calls, output, failed, theme, cwd),
	];
	if (lines.length <= rows) return lines.join("\n");
	const head = Math.max(1, rows - 1);
	return [...lines.slice(0, head), theme.fg("dim", moreLines(lines.length - head))].join("\n");
}

export function registerCodemodeRenderer(pi: ExtensionAPI): void {
	registerGroupMemberPreviewer("codemode", codemodeMemberPreview);
	pi.registerToolRenderer((toolName, next) => {
		// 解析链里返回值就是最终渲染器，不调 next() 不会往下走：非本工具必须交回。
		if (toolName !== "codemode") return next();

		return {
			// 折叠行要贴左缘，与内置工具的 self shell 对齐；宿主在渲染前只读一次
			// renderShell，不随 ctrl+o 变化，所以展开态也走 self。
			renderShell: "self",

			renderCall(args, theme, ctx) {
				const c = ctx as unknown as RenderContext;
				// 进了折叠组：整组由 leader 的调用槽画（leader 画摘要/预览，隐藏成员画 0 行）。
				const grouped = groupCallComponent(c, theme);
				if (grouped !== undefined) return grouped;
				// 折叠态这一行归结果槽（它带得上调用数与输出行数），调用头让位成 0 行。
				if (resultOwnsRow(c)) return makeText(c.lastComponent, "");
				const code = scriptCode(args);
				const header = toolHeader(TOOL_LABEL_CODEMODE, codemodeSummary(code), theme, statusDot(c, theme));
				return makeText(c.lastComponent, callBody(code, theme, c.expanded, header));
			},

			renderResult(result, { expanded, isPartial }, theme, ctx) {
				const c = ctx as unknown as RenderContext;
				const grouped = groupResultComponent(c);
				if (grouped !== undefined) return grouped;
				const calls = readCalls(result.details);
				const output = outputText(result);
				const summary = codemodeSummary(scriptCode(c.args));

				// 流式进行中：折叠态不占第二行，状态点已经在闪；展开态报已经发生的调用。
				if (isPartial) {
					if (!expanded) return makeText(c.lastComponent, "");
					const lines = calls.map((call) => nestedCallLine(call, theme, c.cwd));
					return expandedStatBody(
						c,
						theme,
						"codemode\u0000partial",
						theme.fg("dim", TOOL_PROGRESS_CODEMODE),
						lines,
						(line) => line,
					);
				}

				// 失败：错误原因压成尾巴，全文留给 ctrl+o（与 read 同则）。
				if (c.isError) {
					const stat = theme.fg("error", errorDetail(output));
					if (!expanded) return collapsedRow(c, theme, TOOL_LABEL_CODEMODE, summary, stat);
					return expandedStatBody(
						c,
						theme,
						`codemode\u0000${stat}`,
						stat,
						expandedLines(calls, output, true, theme, c.cwd),
						(line) => line,
					);
				}

				const stat = rowStat(calls, output, theme);
				if (!expanded) return collapsedRow(c, theme, TOOL_LABEL_CODEMODE, summary, stat);
				return expandedStatBody(
					c,
					theme,
					`codemode\u0000${stat}`,
					stat,
					expandedLines(calls, output, false, theme, c.cwd),
					(line) => line,
				);
			},
		};
	});
}
