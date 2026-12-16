/**
 * Builtin tool rendering (read/bash/grep/find/ls/edit/write), CC-aligned.
 *
 * execute delegates to pi's builtin tool factories.
 *
 * 折叠态下每个工具调用只占一行：`⏺ 工具名(参数摘要)  结果摘要`，由结果槽渲染，
 * 调用槽读到认领标记后退让成 0 行（宿主对空文本返回 []，不残留空行）。宽度在
 * render(width) 里才知道，所以整行按可视列截断，绝不折行。流式期间同样只有一
 * 行：调用头的 `（N 行）` 计数承担进度反馈。一个调用要交代多行（subagent 的
 * 每个子任务一行）就走 claimedRows，拼法与截断规则只有一份。
 *
 * ctrl+o 展开回到 CC 形态：`⏺` 调用头 + `⎿` 结果体（bash 输出预览、write/edit
 * diff 卡、完整报错原文）。分组调用由 grouping.ts 折成一行摘要。
 *
 * CC sources for the expanded shapes:
 * - Call row: [dot][bold name][(detail)] (AssistantToolUseMessage)
 * - Dot state: blinking dim while running, green success, red error
 *   (ToolUseLoader, 600ms blink)
 * - Bash detail: 160 visible columns on one row — CC's 2-line budget is
 *   dropped here because the collapsed row must never wrap
 * - Bash result: status line only when there is no output (or on failure);
 *   no output → dim "(No output)"
 * - Result preview budget is in VISUAL rows (post-wrap), head-first, with a
 *   `… +N lines (ctrl+o to expand)` footer; input is sliced to
 *   `rows × wrapWidth × 4` before wrapping (terminal.ts renderTruncatedContent).
 *   Streaming keeps a 5-row TAIL window instead (ShellProgressMessage).
 * - Edit/Write stat: "Added N lines, Removed M lines", numbers bold
 * - Read/Grep stat: "Read N lines" / "Found N files", numbers bold
 * - Write's userFacingName is always "Write"
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";
import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import {
	createBashToolDefinition,
	createEditToolDefinition,
	createFindToolDefinition,
	createGrepToolDefinition,
	createLsToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { type Component, sliceByColumn, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import {
	callSummaryInPath,
	callSummaryPath,
	callSummaryPattern,
	moreLines,
	TOOL_EMPTY_FIND,
	TOOL_EMPTY_GREP,
	TOOL_EMPTY_LS,
	TOOL_ERR_FIND,
	TOOL_ERR_GENERIC,
	TOOL_ERR_LIST,
	TOOL_ERR_READ,
	TOOL_ERR_SEARCH,
	TOOL_IMAGE_DETECTED,
	TOOL_LABEL_BASH,
	TOOL_LABEL_CREATE,
	TOOL_LABEL_FIND,
	TOOL_LABEL_LIST,
	TOOL_LABEL_READ,
	TOOL_LABEL_SEARCH,
	TOOL_LABEL_UPDATE,
	TOOL_LABEL_WRITE,
	TOOL_NO_OUTPUT,
	TOOL_PROGRESS_BASH,
	TOOL_PROGRESS_EDIT,
	TOOL_PROGRESS_FIND,
	TOOL_PROGRESS_LIST,
	TOOL_PROGRESS_READ,
	TOOL_PROGRESS_SEARCH,
	TOOL_PROGRESS_WRITE,
	TOOL_STAT_APPLIED,
	TOOL_STAT_WRITTEN,
	TOOL_TRUNCATED_SUFFIX,
	toolExitCode,
	toolLiveLineCount,
	toolStatBash,
	toolStatEntries,
	toolStatFiles,
	toolStatFoundFiles,
	toolStatLines,
	toolStatRead,
	toolStatWrote,
} from "../messages.js";
import { type ResolvedPalette, resolvePalette } from "../palette.js";
import {
	DiffCardComponent,
	type DiffLine,
	diffLanguage,
	MAX_PREVIEW_LINES,
	MAX_RENDER_LINES,
	type ParsedDiff,
	parseDiff,
	renderDiffStatLine,
	renderSplit,
	renderUnified,
	setDiffPalette,
	shikiHighlighter,
	shikiThemeForPalette,
	shouldUseSplit,
	warmDiffHighlight,
} from "./diff.js";
import {
	armBlink,
	currentBlinkPhase,
	getGroupRenderInfo,
	isHiddenGroupMember,
	makeText,
	registerGroupInvalidator,
	renderCollapsedSummary,
	renderGroupPreview,
} from "./grouping.js";

// CC figures.ts: BLACK_CIRCLE = env.platform === 'darwin' ? '⏺' : '●'.
const BLACK_CIRCLE = process.platform === "darwin" ? "⏺" : "●";

// CC MessageResponse: paddingLeft=2 + "⎿  ". The glyph sits at column 2 — the
// column the tool name starts in on the call row — so a result reads as a child
// of its call. Continuation lines carry a `│` in that column instead of a blank
// gutter, matching the grouped-preview rail.
const RESULT_LEAD = `  ⎿  `;
/** 结果体续行前缀：与 lead 同宽（5 列），竖线落在第 2 列。 */
export const RESULT_INDENT = `  │  `;

// CC BashTool/UI: command header budget. 行数预算取 1（见 truncateCommand）。
const MAX_COMMAND_DISPLAY_CHARS = 160;

// 折叠行里错误原文的上限：整段 stderr 压平后截到这么多码元，完整文本留给 ctrl+o。
const MAX_ROW_TAIL_CHARS = 200;

// Cap the pre-write snapshot read: the write old-content path does a raw
// readFileSync with no ceiling, and parseDiff intermediates on a huge file are
// superlinear. Above this the diff degrades to "Wrote N lines".
const MAX_DIFF_FILE_BYTES = 1_048_576; // 1 MiB
// Bound the per-session snapshot maps so a long session with many writes does
// not keep one old-file copy per toolCallId forever.
const MAX_WRITE_SNAPSHOTS = 64;

/** 展开态组内预览的最小行数（展开预算随终端高度增长，见 expandedPreviewBudget）。 */
const PREVIEW_LINES = 3;
// extra detail ≈ CC's verbose: effectively no truncation, bounded only by pi's
// own 2000-row/50KB tool-layer truncation.
const EXTRA_DETAIL_LINES = 12000;

// CC ShellProgressMessage: the streaming preview is a fixed 5-row tail window.
// Completed results flip to head-first; only the live view tails, because
// tailing is the point while output is still arriving.
const STREAM_PREVIEW_ROWS = 5;

// The expanded-group glance body is composed into one string by the leader, so
// no render width reaches it; the fallback 80 columns only applies when stdout
// is not a tty.
const GROUP_PREVIEW_FALLBACK_WIDTH = 80;
// 展开预算的扣项：编辑器、状态栏与留白大约占这么多终端行。
const EXPANDED_ROWS_RESERVE = 8;

let extraDetail = false;
export function setExtraDetail(v: boolean): void {
	extraDetail = v;
}

/** 分组预览按实际终端宽度数折行：leader 拼串时拿不到 render(width)。 */
function groupPreviewWidth(): number {
	return Math.max(40, (process.stdout.columns ?? GROUP_PREVIEW_FALLBACK_WIDTH) - 2);
}

/**
 * 展开态每个成员的行数预算：把终端一屏的剩余高度摊给所有成员（成员头行
 * 一并扣掉），有空间就多显示、装不下的部分交给滚动条，上限与独立路径同
 * 为 MAX_RENDER_LINES。非 tty（rows 未知）时按 24 行终端估。
 */
function expandedPreviewBudget(members: number): number {
	if (extraDetail) return EXTRA_DETAIL_LINES;
	const rows = process.stdout.rows ?? 24;
	const per = Math.floor((rows - EXPANDED_ROWS_RESERVE - members) / Math.max(1, members));
	return Math.min(MAX_RENDER_LINES, Math.max(PREVIEW_LINES, per));
}

// ---------------------------------------------------------------------------
// Text helpers
// ---------------------------------------------------------------------------

export function shortPath(cwd: string, filePath: string): string {
	if (!filePath) return "";
	let rel: string;
	try {
		rel = relative(cwd, filePath);
	} catch {
		rel = filePath;
	}
	if (!rel.startsWith("..") && !rel.startsWith("/")) return rel || ".";
	const home = process.env.HOME ?? "";
	return home ? filePath.replace(home, "~") : filePath;
}

/**
 * CC BashTool/UI 的单行版：命令先压成一个可视行，再按 160 显示列截断。
 * 按列而不是码元切，中文摘要才不会翻倍超宽，也不会拆裂字素。CC 原本允许
 * 2 行，这里必须压成 1 行——折叠态的整行不能折行。
 */
function truncateCommand(command: string): string {
	const flat = command.replace(/\s+/g, " ").trim();
	if (visibleWidth(flat) <= MAX_COMMAND_DISPLAY_CHARS) return flat;
	// width-aware, grapheme-safe; ellipsis counts toward the budget.
	return truncateToWidth(flat, MAX_COMMAND_DISPLAY_CHARS, "…");
}

export function summarizeText(text: string, max = 60): string {
	const flat = text.replace(/\s+/g, " ").trim();
	// 按终端列而不是码元截：中文一字占 2 列，按长度算会让摘要翻倍超宽。
	return visibleWidth(flat) > max ? truncateToWidth(flat, max, "…") : flat;
}

export function resultText(result: unknown): string {
	const r = result as { content?: Array<{ type: string; text?: string }> } | undefined;
	if (!r || !Array.isArray(r.content)) return "";
	return r.content
		.filter((b) => b.type === "text")
		.map((b) => b.text ?? "")
		.join("\n");
}

function resultHasImage(result: unknown): boolean {
	const r = result as { content?: Array<{ type: string }> } | undefined;
	return !!r && Array.isArray(r.content) && r.content.some((b) => b.type === "image");
}

// pi's human-readable empty-result sentences — non-empty lines that mean
// "nothing found" and must count as zero, not one.
const EMPTY_SENTINELS = new Set(["No matches found", "No files found matching pattern", "(empty directory)"]);

function isEmptySentinel(text: string): boolean {
	return EMPTY_SENTINELS.has(text.trim());
}

/** Strip pi's trailing notices block. grep/find/ls append `\n\n[<notices>]`
 *  (e.g. "[500 results limit reached…]") to the result text; counting it as a
 *  result line inflates every at-limit stat by one. */
function stripNoticesTrailer(text: string): string {
	return text.replace(/\n\n\[[^\n]*\]\s*$/, "");
}

/**
 * The host builds its builtin tools from settings — read:{autoResizeImages},
 * bash:{commandPrefix, shellPath}. Re-creating a definition in execute without
 * them drops the user's options, and pi does not expose its SettingsManager to
 * extensions, so read the same merged settings: global agent settings overridden
 * by project settings.
 */
function hostToolSettings(cwd: string): { shellPath?: string; commandPrefix?: string; autoResizeImages: boolean } {
	const home = homedir();
	let shellPath: string | undefined;
	let commandPrefix: string | undefined;
	let autoResize: boolean | undefined;
	for (const path of [join(home, ".pi", "agent", "settings.json"), join(cwd, ".pi", "settings.json")]) {
		try {
			if (!existsSync(path)) continue;
			const raw = JSON.parse(readFileSync(path, "utf8")) as {
				shellPath?: string;
				shellCommandPrefix?: string;
				images?: { autoResize?: boolean };
			};
			if (typeof raw.shellPath === "string") shellPath = raw.shellPath;
			if (typeof raw.shellCommandPrefix === "string") commandPrefix = raw.shellCommandPrefix;
			if (typeof raw.images?.autoResize === "boolean") autoResize = raw.images.autoResize;
		} catch {
			/* unreadable settings file — fall through to defaults */
		}
	}
	// settings-manager normalizes ~ in shellPath before use; mirror that.
	if (shellPath?.startsWith("~")) shellPath = join(home, shellPath.slice(1));
	return { shellPath, commandPrefix, autoResizeImages: autoResize ?? true };
}

/**
 * Parse pi's real unified patch (edit result.details.patch) into a ParsedDiff.
 * The patch carries true hunk positions and file context; concatenating edits[]
 * numbered every change from line 1. Returns null when there is no parseable
 * hunk so callers can fall back.
 */
function parsePatchToDiff(patch: string): ParsedDiff | null {
	const rawLines = patch.split("\n");
	if (rawLines[rawLines.length - 1] === "") rawLines.pop();
	const lines: DiffLine[] = [];
	let added = 0;
	let removed = 0;
	let chars = 0;
	let oldLine = 0;
	let newLine = 0;
	let inHunk = false;
	let prevHunk: { oldStart: number; oldLines: number } | null = null;
	for (const rawWithCr of rawLines) {
		// pi splits the patch on "\n" only, so CRLF files leave a trailing \r on
		// every line — carriage returns wipe the drawn gutter at render time (same
		// cleanse as diff.ts fromPatch).
		const raw = rawWithCr.endsWith("\r") ? rawWithCr.slice(0, -1) : rawWithCr;
		const h = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(raw);
		if (h) {
			const oldStart = Number(h[1]);
			const oldCount = h[2] !== undefined ? Number(h[2]) : 1;
			if (prevHunk) {
				// Same sep semantics as fromPatch: gap = unchanged lines skipped.
				const gap = oldStart - (prevHunk.oldStart + prevHunk.oldLines);
				lines.push({ type: "sep", oldNum: null, newNum: gap > 0 ? gap : null, content: "" });
			}
			prevHunk = { oldStart, oldLines: oldCount };
			oldLine = oldStart;
			newLine = Number(h[3]);
			inHunk = true;
			continue;
		}
		if (!inHunk) continue; // ---/+++ file headers
		if (raw.startsWith("\\")) continue; // "\ No newline at end of file"
		const marker = raw[0];
		const text = raw.slice(1);
		if (marker === "+") {
			lines.push({ type: "add", oldNum: null, newNum: newLine, content: text });
			newLine += 1;
			added += 1;
			chars += text.length;
		} else if (marker === "-") {
			lines.push({ type: "del", oldNum: oldLine, newNum: null, content: text });
			oldLine += 1;
			removed += 1;
			chars += text.length;
		} else {
			// " " context; some generators emit blank context lines with no marker.
			lines.push({ type: "ctx", oldNum: oldLine, newNum: newLine, content: text });
			oldLine += 1;
			newLine += 1;
			chars += text.length;
		}
	}
	return lines.length > 0 ? { lines, added, removed, chars } : null;
}

/** CC countLines: a trailing EOL terminates the last line, it does not start a
 *  new one. */
function countLines(text: string): number {
	if (text === "") return 0;
	return text.endsWith("\n") ? text.split("\n").length - 1 : text.split("\n").length;
}

/** CC GrepTool files_with_matches: N = unique files. pi emits one line per
 *  match as `path:lineno: text`, and with context>0 also context lines as
 *  `path-lineno- text`. Count files from MATCH lines only; treating unparseable
 *  lines as files inflated the count by one per context line. */
function countGrepFiles(lines: string[]): number {
	const files = new Set<string>();
	for (const line of lines) {
		const m = /^(.+?):\d+: /.exec(line);
		if (m) files.add(m[1]!);
	}
	// Output with no parseable match line at all (defensive): fall back to
	// counting distinct raw lines so the stat is never a hard 0 for real output.
	if (files.size === 0 && lines.length > 0) return new Set(lines).size;
	return files.size;
}

// ---------------------------------------------------------------------------
// CC-faithful visual-row truncation (port of CC terminal.ts renderTruncatedContent)
//
// The preview budget counts VISUAL rows, not logical lines: a minified line is
// one logical line and hundreds of rows. Two guards keep the work bounded:
//   1. budget in visual rows, hard-chunking long lines by width;
//   2. slice the input to `rows * wrapWidth * 4` BEFORE wrapping and estimate
//      the remainder from raw length, so cost scales with the budget.
// ---------------------------------------------------------------------------

/** Only wrap enough input to fill the budget. The ×4 slack covers ANSI escapes
 *  and wide characters that make bytes ≠ columns. */
function preWrapCharCap(rows: number, wrapWidth: number): number {
	return Math.max(1, rows) * wrapWidth * 4;
}

/** Trims each chunk's trailing whitespace but keeps a leading space: hard
 *  chunking can start a row mid-gap, and CC preserves that alignment rather
 *  than re-flowing the text. */
function trimTrailingSpace(text: string): string {
	return text.replace(/[ \t]+$/, "");
}

/**
 * wrapText — split into visual rows by hard-chunking at `wrapWidth` (not word
 * wrapping: shell output is not prose), then keep the first `rows`. One extra
 * row is shown rather than spending it on a "+1 lines" hint.
 */
function visualRowsHead(text: string, wrapWidth: number, rows: number): { shown: string[]; remaining: number } {
	const width = Math.max(1, Math.floor(wrapWidth));
	const wrapped: string[] = [];
	for (const line of text.split("\n")) {
		const lineWidth = visibleWidth(line);
		if (lineWidth <= width) {
			wrapped.push(trimTrailingSpace(line));
		} else {
			// ANSI-aware chunking; sliceByColumn re-opens active SGR state per chunk.
			// Its 3rd argument is a LENGTH, not an end column — passing `col + width`
			// yields ever-widening chunks that overflow the gutter.
			for (let col = 0; col < lineWidth; col += width) {
				wrapped.push(trimTrailingSpace(sliceByColumn(line, col, width)));
				// Stop early once past the budget — the caller only needs `rows` plus
				// enough to know that more exists.
				if (wrapped.length > rows + 1) break;
			}
		}
		if (wrapped.length > rows + 1) break;
	}
	const remaining = wrapped.length - rows;
	// Exactly one row past the fold: show it instead.
	if (remaining === 1) return { shown: wrapped.slice(0, rows + 1), remaining: 0 };
	return { shown: wrapped.slice(0, rows), remaining: Math.max(0, remaining) };
}

/**
 * renderTruncatedContent — head-first visual-row preview with a `… 还有 N 行` tail.
 * `rows` is the visual-row budget; `wrapWidth` is the content width
 * (terminal width minus the gutter).
 */
function renderTruncatedContent(
	text: string,
	wrapWidth: number,
	rows: number,
	theme: Theme,
	styleLine: (line: string) => string,
): string {
	const trimmed = text.replace(/\s+$/, "");
	if (trimmed === "") return "";
	const width = Math.max(1, Math.floor(wrapWidth));

	// Guard 2: bound the work by the budget, not by the input size.
	const maxChars = preWrapCharCap(rows, width);
	const preTruncated = trimmed.length > maxChars;
	const forWrapping = preTruncated ? trimmed.slice(0, maxChars) : trimmed;

	const { shown, remaining } = visualRowsHead(forWrapping, width, rows);

	// When the input was pre-sliced the true remainder is unknown, so estimate it
	// from raw length rather than wrapping the rest.
	const estimated = preTruncated ? Math.max(remaining, Math.ceil(trimmed.length / width) - rows) : remaining;

	let out = shown.map((l) => styleLine(l === "" ? " " : l)).join("\n");
	if (estimated > 0) {
		out += `\n${theme.fg("dim", moreLines(estimated))}`;
	}
	return out;
}

/** Content width available to a result body: terminal width minus the `⎿  `
 *  gutter. Render-time width is unknown when renderResult() builds the string,
 *  so bodies that need it are built inside the component's render(width). */
function resultContentWidth(width: number): number {
	return Math.max(10, Math.floor(width) - RESULT_CONTENT_COL);
}

/**
 * The streaming counterpart: CC ShellProgressMessage tails the last `rows` and
 * clips to that height. Same visual-row budget as the completed path, opposite
 * direction, no expand hint (the result is not final yet).
 */
function tailVisualRows(lines: string[], wrapWidth: number, rows: number, styleLine: (line: string) => string): string {
	const width = Math.max(1, Math.floor(wrapWidth));
	// Only the last `rows` logical lines can contribute, and each contributes at
	// most `rows` visual rows — so cap the input the same way the head path does
	// instead of wrapping a 50KB minified line to find its tail.
	const candidates = lines.slice(-rows);
	const out: string[] = [];
	// Walk backwards, prepending, so `out` stays in display order throughout.
	for (let i = candidates.length - 1; i >= 0 && out.length < rows; i--) {
		const line = candidates[i]!;
		const lineWidth = visibleWidth(line);
		if (lineWidth <= width) {
			out.unshift(line);
			continue;
		}
		// Take this line's LAST chunks (its visual tail), on the same chunk
		// boundaries the head path uses, and prepend them in order.
		const chunkCount = Math.ceil(lineWidth / width);
		const need = rows - out.length;
		const firstChunk = Math.max(0, chunkCount - need);
		const chunks: string[] = [];
		for (let ci = firstChunk; ci < chunkCount; ci++) {
			// 3rd arg is a length, not an end column.
			chunks.push(sliceByColumn(line, ci * width, width));
		}
		out.unshift(...chunks);
	}
	return out
		.slice(-rows)
		.map((l) => styleLine(l === "" ? " " : l))
		.join("\n");
}

function collectNonEmptyLines(text: string, tailLimit?: number): { lines: string[]; total: number } {
	const keepTail = typeof tailLimit === "number";
	const limit = keepTail ? Math.max(0, Math.floor(tailLimit)) : 0;
	const lines: string[] = [];
	let total = 0;
	for (const line of text.split("\n")) {
		if (line.trim().length > 0) {
			total++;
			if (!keepTail) lines.push(line);
			else if (limit > 0) {
				if (lines.length === limit) lines.shift();
				lines.push(line);
			}
		}
	}
	return { lines, total };
}

// ---------------------------------------------------------------------------
// Theme / palette
// ---------------------------------------------------------------------------

function getPalette(theme: Theme): ResolvedPalette {
	return resolvePalette(theme.name, (token) => {
		try {
			return theme.fg(token as never, "x");
		} catch {
			return undefined;
		}
	});
}

// CC ToolUseLoader — color = isUnresolved ? dim : isError ? 'error' : 'success'.
// While running the dot blinks on/off.
export function statusDot(ctx: RenderContext, theme: Theme): string {
	if (ctx.isError) return theme.fg("error", BLACK_CIRCLE);
	if (ctx.isPartial) {
		if (ctx.executionStarted) {
			// Register this component so blinkTick toggles it too — without this
			// the dot freezes (and phase=false renders an invisible space).
			armBlink(ctx.toolCallId, ctx.invalidate);
			return currentBlinkPhase(ctx.toolCallId) ? theme.fg("dim", BLACK_CIRCLE) : " ";
		}
		return theme.fg("dim", BLACK_CIRCLE);
	}
	return theme.fg("success", BLACK_CIRCLE);
}

/** CC AssistantToolUseMessage — bold default-color name + (summary)，不带状态点。 */
export function toolBody(tool: string, summary: string, theme: Theme): string {
	const label = theme.bold(tool);
	return summary ? `${label}(${summary})` : label;
}

// CC AssistantToolUseMessage — bold default-color name + (summary).
export function toolHeader(tool: string, summary: string, theme: Theme, dot: string): string {
	return `${dot} ${toolBody(tool, summary, theme)}`;
}

// ---------------------------------------------------------------------------
// Result prefix: `  ⎿  ` first line, 5-space continuation
// ---------------------------------------------------------------------------

export function withResultLead(theme: Theme, text: string): string {
	const lead = theme.fg("dim", RESULT_LEAD);
	return `${lead}${text}`;
}

/** Indent continuation lines to align after the `⎿  ` lead, with the rail. */
export function indentResultBody(text: string): string {
	return text
		.split("\n")
		.map((line, i) => (i === 0 ? line : `${RESULT_INDENT}${line}`))
		.join("\n");
}

// ---------------------------------------------------------------------------
// Result-body wrapping. A body renders as `  ⎿  ` on line 0 and a 5-space
// indent on every continuation; the content column is 5. pi-tui Text word-wraps
// a long logical line back to column 0, so we wrap here with a fixed 5-column
// hanging indent, matching CC's MessageResponse gutter.
// ---------------------------------------------------------------------------

/** Visible width of the `⎿  ` lead / continuation indent = the content column. */
const RESULT_CONTENT_COL = RESULT_INDENT.length; // 5

/**
 * Wrap `text` (already prefixed: line 0 with the ⎿ lead, later lines with the
 * rail) to `width`, re-indenting word-wrap continuations to column `indent`.
 * The first `indent` visible columns of each logical line are treated as a
 * fixed gutter; only the content past them wraps, and continuation rows get the
 * rail gutter so they align under the content, not at column 0.
 */
function wrapResultBody(text: string, width: number, indent: number): string[] {
	const out: string[] = [];
	const maxWidth = Math.max(1, Math.floor(width));
	const pad = RESULT_INDENT;
	const contentWidth = Math.max(1, maxWidth - indent);
	for (const logical of text.split("\n")) {
		if (visibleWidth(logical) <= maxWidth) {
			out.push(logical);
			continue;
		}
		// Split the fixed gutter from the content (ANSI-aware). The lead and the
		// 5-space indent both occupy exactly `indent` visible columns.
		const gutter = sliceByColumn(logical, 0, indent);
		const content = sliceByColumn(logical, indent, Number.MAX_SAFE_INTEGER);
		const wrapped = wrapTextWithAnsi(content, contentWidth);
		out.push(`${gutter}${wrapped[0] ?? ""}`);
		for (let i = 1; i < wrapped.length; i++) out.push(`${pad}${wrapped[i]}`);
	}
	// Component.render() has a hard width contract. Keep a final ANSI-aware
	// guard even when an upstream line contains unusual whitespace or controls.
	return out.map((line) => (visibleWidth(line) <= maxWidth ? line : truncateToWidth(line, maxWidth, "")));
}

class CachedTextComponent implements Component {
	private text = "";
	private cachedWidth = -1;
	private cachedLines: string[] | undefined;
	setText(text: string): void {
		if (this.text === text) return;
		this.text = text;
		this.invalidate();
	}
	render(width: number): string[] {
		if (this.cachedLines && this.cachedWidth === width) return this.cachedLines;
		const lines = this.text === "" ? [] : wrapResultBody(this.text, width, RESULT_CONTENT_COL);
		this.cachedWidth = width;
		this.cachedLines = lines;
		return lines;
	}
	invalidate(): void {
		this.cachedWidth = -1;
		this.cachedLines = undefined;
	}
}

function cachedText(last: unknown, text: string): CachedTextComponent {
	// Reuse `last` only when it is really a CachedTextComponent: ctrl+o on a
	// write-new-file result swaps in a DiffCardComponent, and calling setText on
	// it throws (pi then falls back to raw rendering).
	const t = last instanceof CachedTextComponent ? last : new CachedTextComponent();
	t.setText(text);
	return t;
}

/**
 * A result body whose preview budget depends on the render width, so the text
 * can only be built inside render(width) (CC reads `useTerminalSize().columns`
 * for the same reason).
 *
 * `build(contentWidth)` returns the un-prefixed body; this component adds the
 * `⎿  ` lead + 5-column hanging indent and caches per width.
 */
class WidthBudgetedBodyComponent implements Component {
	private build: (contentWidth: number) => string = () => "";
	private lead = RESULT_LEAD;
	private key = "";
	private cachedWidth = -1;
	private cachedLines: string[] | undefined;
	/** `key` identifies the inputs (including the theme-resolved lead); when it
	 *  is unchanged the per-width cache survives the re-render. */
	setBuild(key: string, lead: string, build: (contentWidth: number) => string): void {
		this.build = build;
		this.lead = lead;
		if (this.key === key) return;
		this.key = key;
		this.invalidate();
	}
	render(width: number): string[] {
		if (this.cachedLines && this.cachedWidth === width) return this.cachedLines;
		const body = this.build(resultContentWidth(width));
		// The body is already within budget; wrapResultBody only applies the gutter
		// and enforces Component.render()'s width contract.
		const lines = body === "" ? [] : wrapResultBody(`${this.lead}${indentResultBody(body)}`, width, RESULT_CONTENT_COL);
		this.cachedWidth = width;
		this.cachedLines = lines;
		return lines;
	}
	invalidate(): void {
		this.cachedWidth = -1;
		this.cachedLines = undefined;
	}
}

function widthBudgetedBody(
	last: unknown,
	theme: Theme,
	key: string,
	build: (contentWidth: number) => string,
): WidthBudgetedBodyComponent {
	// Same instanceof guard as cachedText: ctrl+o can swap the component type
	// between renders, and .setBuild on a foreign object throws.
	const c = last instanceof WidthBudgetedBodyComponent ? last : new WidthBudgetedBodyComponent();
	const lead = theme.fg("dim", RESULT_LEAD);
	// The theme name is part of the cache key so a live theme switch repaints
	// instead of serving stale colors.
	c.setBuild(`${theme.name}\u0000${key}`, lead, build);
	return c;
}

// ---------------------------------------------------------------------------
// Live preview state (bash streaming)
// ---------------------------------------------------------------------------

/** Live line count stored in renderer state, read by renderCall for the trailing. */
const LIVE_LINE_COUNT_KEY = "_liveLineCount";

function setLiveLineCount(ctx: RenderContext, count: number): void {
	(ctx.state as Record<string, unknown>)[LIVE_LINE_COUNT_KEY] = count;
}

function getLiveLineCount(ctx: RenderContext): number | undefined {
	const v = (ctx.state as Record<string, unknown>)[LIVE_LINE_COUNT_KEY];
	return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined;
}

/** CC-style `(N lines)` trailing on the call header while streaming. */
function liveLineCountTrailing(ctx: RenderContext, theme: Theme): string {
	if (!ctx.isPartial) return "";
	const count = getLiveLineCount(ctx);
	if (count === undefined) return "";
	return ` ${theme.fg("muted", toolLiveLineCount(count))}`;
}

// ---------------------------------------------------------------------------
// One-line mode: a collapsed tool call occupies one visual row per entry
// ---------------------------------------------------------------------------

/**
 * 承载折叠行的组件。`Text` 会 word-wrap、`CachedTextComponent` 会按 `⎿` 悬挂缩进
 * 折行，两者都可能把长命令/长路径推成两行，所以每一行只能在这里按 width 截断。
 * 一个块可以装多行（subagent 给每个子任务一行），行与行各自截断、互不牵连。
 */
class RowBlockComponent implements Component {
	private build: (width: number) => string[] = () => [];
	private key = "";
	private cachedWidth = -1;
	private cachedLines: string[] | undefined;
	/** `key` 覆盖全部输入（含主题名）；不变时同一宽度的缓存跨帧存活。 */
	setBuild(key: string, build: (width: number) => string[]): void {
		this.build = build;
		if (this.key === key) return;
		this.key = key;
		this.invalidate();
	}
	render(width: number): string[] {
		if (this.cachedLines && this.cachedWidth === width) return this.cachedLines;
		this.cachedWidth = width;
		// 空行不占位：调用槽退让、任务还没开跑这些形态都该是 0 行，而不是留空行。
		this.cachedLines = this.build(Math.max(1, Math.floor(width))).filter((line) => line !== "");
		return this.cachedLines;
	}
	invalidate(): void {
		this.cachedWidth = -1;
		this.cachedLines = undefined;
	}
}

function rowBlock(last: unknown, key: string, build: (width: number) => string[]): RowBlockComponent {
	// 与 cachedText 同款 instanceof 守卫：ctrl+o 会在同一槽位换组件类型。
	const c = last instanceof RowBlockComponent ? last : new RowBlockComponent();
	c.setBuild(key, build);
	return c;
}

/** 单行槽位：build 只准交回一行（宿主示例渲染器和分组 leader 走这条）。 */
function oneLine(last: unknown, key: string, build: (width: number) => string): RowBlockComponent {
	return rowBlock(last, key, (width) => [build(width)]);
}

/** 拼 `⏺ 工具名(参数摘要)  结果摘要`，并按可用列截到一行。 */
function oneLineHeader(width: number, dot: string, label: string, summary: string, tail: string): string {
	const head = `${dot} ${label}`;
	const join = (sum: string, tl: string): string => {
		let line = head;
		if (sum) line += `(${sum})`;
		if (tl) line += `  ${tl}`;
		return line;
	};
	const full = join(summary, tail);
	if (visibleWidth(full) <= width) return full;
	// 结果摘要（行数、退出码、报错原因）才是这一行要传达的信息，先砍参数摘要。
	const tailCost = tail ? 2 + visibleWidth(tail) : 0;
	const sumBudget = width - visibleWidth(head) - 2 - tailCost;
	if (summary && sumBudget >= 6) {
		const cut = join(truncateToWidth(summary, sumBudget, "…"), tail);
		if (visibleWidth(cut) <= width) return cut;
	}
	return truncateToWidth(full, width, "…");
}

/** 折叠块里的一行：状态点（含颜色）、粗体标签、参数摘要、结果尾巴，拼法见 oneLineHeader。 */
export type CollapsedRow = {
	dot: string;
	label: string;
	summary: string;
	tail: string;
};

/** 缓存键覆盖主题名和全部行的内容——状态点一闪、计数一变就得重拼。 */
function rowsKey(theme: Theme, rows: readonly CollapsedRow[]): string {
	return `${theme.name}\u0000${rows.map((r) => `${r.dot}\u0001${r.label}\u0001${r.summary}\u0001${r.tail}`).join("\u0002")}`;
}

/**
 * 折叠块：一行或多行，每行都按 oneLineHeader 的同一优先级截断，绝不折行。不认领行槽，
 * 只在 claimedRows 内部用。
 */
function collapsedRows(ctx: RenderContext, theme: Theme, rows: readonly CollapsedRow[]): Component {
	const key = rowsKey(theme, rows);
	return rowBlock(ctx.lastComponent, key, (width) =>
		rows.map((r) => oneLineHeader(width, r.dot, r.label, r.summary, r.tail)),
	);
}

/**
 * 结果槽认领这一行时写进 renderer state 的标记。宿主 call/result 两个渲染槽共享
 * 同一个 state 对象，按 toolCallId 天然隔离（见 tool-execution.js 的 rendererState）。
 */
const ROW_OWNER_KEY = "_oneLineRow";

/** 折叠态且结果槽已接管这一行（或这一整块）→ 调用槽必须渲染 0 行。 */
export function resultOwnsRow(ctx: RenderContext): boolean {
	return !ctx.expanded && typeof (ctx.state as Record<string, unknown>)[ROW_OWNER_KEY] === "string";
}

/**
 * 结果槽声明这一行（这一整块）归它。宿主每轮先 renderCall 再 renderResult，所以结果刚到达的
 * 那一帧调用头先画了一行，需要重绘一次让调用槽退让。整条隐去（结果槽交回 0 行）时也用它
 * 认领，调用槽照样退让。同一 key 不再重绘——ctx.invalidate() 会重跑两个渲染器，没守卫就是
 * 自循环（_wwkDone 那条注释写的就是这个坑）。
 */
export function claimRow(ctx: RenderContext, key: string): void {
	const st = ctx.state as Record<string, unknown>;
	if (st[ROW_OWNER_KEY] === key) return;
	st[ROW_OWNER_KEY] = key;
	// 必须推到微任务：同步 invalidate 会重入 updateDisplay，而宿主是在同一个容器上
	// 接着 addChild 的，外层那次 resultRenderer 的返回值会在重入之后追加一份，同一行
	// 被画两遍。微任务在当前同步栈清空后才跑，那一帧已经结束。
	queueMicrotask(() => ctx.invalidate());
}

/** 结果槽认领这个折叠块：调用槽读到标记后退让成 0 行，块里第一行就是它的调用头。 */
export function claimedRows(ctx: RenderContext, theme: Theme, rows: readonly CollapsedRow[]): Component {
	claimRow(ctx, rowsKey(theme, rows));
	return collapsedRows(ctx, theme, rows);
}

// ---------------------------------------------------------------------------
// 编辑行尾的诊断附加槽
// ---------------------------------------------------------------------------

/** 诊断摘要写进编辑行 renderer state 的键；ctx.state 按 toolCallId 隔离，天然不串行。 */
const DIAG_TAIL_KEY = "_editDiagTail";

/** 诊断槽上限：只服务紧跟编辑之后的一条通知，几十条足够，多出的按 FIFO 丢掉。 */
const MAX_EDIT_DIAG_SLOTS = 64;

/**
 * 编辑行槽：write/edit 的 renderCall 一跑就登记，键是 toolCallId。pi-lsp 在
 * tool_execution_end 之后发的诊断通知带着同一个 toolCallId，据此并进那一行的行尾。
 */
type EditDiagSlot = {
	state: Record<string, unknown>;
	invalidate: () => void;
};

const editDiagSlots = new Map<string, EditDiagSlot>();

/** write/edit 的调用槽登记一次，结果槽稍后重画时读同一个 state。 */
function registerEditDiagSlot(ctx: RenderContext): void {
	editDiagSlots.delete(ctx.toolCallId);
	editDiagSlots.set(ctx.toolCallId, { state: ctx.state, invalidate: ctx.invalidate });
	while (editDiagSlots.size > MAX_EDIT_DIAG_SLOTS) {
		const oldest = editDiagSlots.keys().next().value;
		if (oldest === undefined) break;
		editDiagSlots.delete(oldest);
	}
}

/**
 * 把诊断摘要并进那次编辑的行尾。命中返回 true，调用方据此让自己不占行；
 * 没有对应编辑行（历史重放、别的会话）返回 false，调用方退回自画一行。
 */
export function attachEditDiagnostics(toolCallId: string, stat: string): boolean {
	const slot = editDiagSlots.get(toolCallId);
	if (!slot) return false;
	if (slot.state[DIAG_TAIL_KEY] !== stat) {
		slot.state[DIAG_TAIL_KEY] = stat;
		// 与 claimRow 同则：渲染期同步 invalidate 会重入。
		queueMicrotask(() => slot.invalidate());
	}
	return true;
}

/** 折叠态编辑行的尾巴：增删统计后接诊断摘要，两段都用 ` · ` 连。 */
function editTailWithDiagnostics(ctx: RenderContext, stat: string): string {
	const diag = ctx.state[DIAG_TAIL_KEY];
	if (typeof diag !== "string" || diag === "") return stat;
	return stat ? `${stat} · ${diag}` : diag;
}

// ---------------------------------------------------------------------------
// write 的旧文件快照
// ---------------------------------------------------------------------------

/**
 * Snapshot the old file content before execution so renderResult can diff even
 * if renderCall never ran (resume, compaction).
 *
 * Lifetime: filled in execute and read across re-renders. Expand toggles re-run
 * renderCall/renderResult AFTER tool_execution_end, so this must NOT be cleared
 * there — otherwise an existing file flips to "Create" + whole-file-added on
 * the next render. Cleared per session and bounded to MAX_WRITE_SNAPSHOTS
 * (FIFO); toolCallIds are unique per session, so no cross-session staleness.
 * 提到模块层是因为展开组预览也要用它给 write 成员拼 diff。
 */
const writeOldContent = new Map<string, string>();
const writeExistedBefore = new Map<string, boolean>();
// toolCallIds whose old file exceeded MAX_DIFF_FILE_BYTES: skip the diff and
// render "Wrote N lines" instead of reading the whole file into memory.
const writeOversize = new Set<string>();

/** Insert into a snapshot map, evicting the oldest key past the cap. */
function boundSnapshots(): void {
	while (writeOldContent.size > MAX_WRITE_SNAPSHOTS) {
		const oldest = writeOldContent.keys().next().value;
		if (oldest === undefined) break;
		writeOldContent.delete(oldest);
		writeExistedBefore.delete(oldest);
		writeOversize.delete(oldest);
	}
}

const GEOM_KEY = "_groupGeom";

/**
 * 分组预览的串拼直接读 stdout 的宽高算预算；resize 后宿主只会重调
 * render(width) 而不会重跑 renderCall，拼好的串会停在旧尺寸。检测到几何变化
 * 就补一次 invalidate 让本组重拼；同尺寸不重复，不会自循环。
 */
function invalidateOnGeometryChange(ctx: RenderContext): void {
	const st = ctx.state as Record<string, unknown>;
	const geom = `${process.stdout.columns ?? 0}x${process.stdout.rows ?? 0}`;
	if (st[GEOM_KEY] === geom) return;
	st[GEOM_KEY] = geom;
	queueMicrotask(() => ctx.invalidate());
}

/** 折叠行：`⏺` 状态点 + 工具名 + 参数摘要 + 结果摘要，合成一行（认领单行块）。 */
export function collapsedRow(
	ctx: RenderContext,
	theme: Theme,
	label: string,
	summary: string,
	tail: string,
): Component {
	return claimedRows(ctx, theme, [{ dot: statusDot(ctx, theme), label: theme.bold(label), summary, tail }]);
}

/**
 * 分组 leader 的渲染结果：折叠相位是一行摘要（按列截断，不能带 `⎿` 悬挂缩进），
 * 预览相位仍是多行块（继续走 cachedText）。
 */
function groupComponent(ctx: RenderContext, theme: Theme, grouped: string): Component {
	if (getGroupRenderInfo(ctx.toolCallId, ctx.expanded)?.phase !== "collapsed") {
		return cachedText(ctx.lastComponent, grouped);
	}
	return oneLine(ctx.lastComponent, `${theme.name}\u0000group\u0000${grouped}`, (width) =>
		visibleWidth(grouped) > width ? truncateToWidth(grouped, width, "…") : grouped,
	);
}

/** 展开态错误全文压成一行摘要，与折叠行共用同一截断规则。 */
function flattenError(text: string): string {
	return summarizeText(text, MAX_ROW_TAIL_CHARS);
}

// --- 参数摘要：调用头与折叠行都读同一份，避免两处形态漂移 ---

/** `shortPath(args.path)`，read/write/edit 共用。 */
export function summaryPath(ctx: RenderContext, args: unknown): string {
	return shortPath(ctx.cwd, String((args as { path?: string } | undefined)?.path ?? ""));
}

/** ls 的摘要：缺省路径是当前目录。 */
function summaryLs(ctx: RenderContext, args: unknown): string {
	return shortPath(ctx.cwd, String((args as { path?: string } | undefined)?.path ?? "."));
}

/** bash 的摘要：命令压成单行。 */
function summaryBash(args: unknown): string {
	return truncateCommand(String((args as { command?: string } | undefined)?.command ?? ""));
}

/** grep 的摘要：CC 形态 `模式："foo"，路径："src"`。 */
function summaryGrep(args: unknown): string {
	let summary = callSummaryPattern(String((args as { pattern?: string } | undefined)?.pattern ?? ""));
	const path = (args as { path?: string } | undefined)?.path;
	if (path) summary += callSummaryPath(String(path));
	return summary;
}

/** find 的摘要：CC 形态 `"*.ts" 在 src`。 */
function summaryFind(args: unknown): string {
	let summary = `"${summarizeText(String((args as { pattern?: string } | undefined)?.pattern ?? ""), 40)}"`;
	const path = (args as { path?: string } | undefined)?.path;
	if (path) summary += callSummaryInPath(String(path));
	return summary;
}

// ---------------------------------------------------------------------------
// Group-aware render slots
// ---------------------------------------------------------------------------

export type RenderContext = {
	state: Record<string, unknown>;
	lastComponent: unknown;
	invalidate: () => void;
	toolCallId: string;
	cwd: string;
	executionStarted: boolean;
	argsComplete: boolean;
	isPartial: boolean;
	expanded: boolean;
	isError: boolean;
	args: unknown;
};

function displayPathFor(ctx: RenderContext): (p: string) => string {
	return (p: string) => shortPath(ctx.cwd, p);
}

/**
 * The ctrl+o-expanded body shared by read/grep/find/ls: a stat line plus the
 * result rows, budgeted in VISUAL rows at render width. These are already the
 * expanded view, so the ceiling is MAX_RENDER_LINES.
 * `styleLine` 默认把正文压成暗色；正文自带着色（codemode 的嵌套调用行）时由调用方传恒等函数。
 */
export function expandedStatBody(
	ctx: RenderContext,
	theme: Theme,
	key: string,
	stat: string,
	lines: string[],
	styleLine: (line: string) => string = (line) => theme.fg("dim", line),
): Component {
	const joined = lines.join("\n");
	return widthBudgetedBody(
		ctx.lastComponent,
		theme,
		`${key}\u0000${joined.length}\u0000${joined.slice(0, 4096)}`,
		(contentWidth) => {
			const body = renderTruncatedContent(joined, contentWidth, MAX_RENDER_LINES, theme, styleLine);
			return body === "" ? stat : `${stat}\n${body}`;
		},
	);
}

/** 成员在展开组里的预览：状态点、工具名、参数、结果都从 ToolRecord 取。 */
export type GroupMember = {
	toolCallId: string;
	toolName: string;
	args: unknown;
	status: string;
	result: unknown;
	partialText?: string;
};

/** 插件式成员预览：不在本模块注册的工具（codemode）自己拼展开组里的结果预览。 */
export type GroupMemberPreviewer = (m: GroupMember, theme: Theme, rows: number, cwd: string) => string;

/** 工具名 → 预览拼装函数；codemode 在 registerCodemodeRenderer 里登记。 */
const groupMemberPreviewers = new Map<string, GroupMemberPreviewer>();

/** 供 builtins 之外的渲染器为展开组里的成员登记自己的预览拼装。 */
export function registerGroupMemberPreviewer(toolName: string, previewer: GroupMemberPreviewer): void {
	groupMemberPreviewers.set(toolName, previewer);
}

/**
 * edit/write 成员在展开组里的预览：统计行 + 统一格式的 diff，总行数封顶 rows。
 * 二者独立路径的 diff 卡是 Component，组预览拼的是纯串，所以这里直接调底层 renderUnified。
 */
function diffMemberPreview(diff: ParsedDiff, path: string, theme: Theme, rows: number, emptyStat: string): string {
	const stat = renderDiffStatLine(diff.added, diff.removed) || emptyStat;
	if (rows <= 1 || diff.lines.length === 0) return theme.fg("dim", stat);
	const palette = getPalette(theme);
	setDiffPalette(palette);
	const width = Math.max(20, groupPreviewWidth() - 4);
	const body = renderUnified(palette, diff, width, {
		maxLines: rows - 1,
		language: diffLanguage(path),
		highlight: shikiHighlighter(),
	});
	return [theme.fg("dim", stat), ...body].join("\n");
}

/** edit 成员：details.patch 优先，旧记录退回 edits[] 拼 diff（与独立路径同口径）。 */
function editMemberPreview(m: GroupMember, theme: Theme, rows: number): string {
	const args = (m.args ?? {}) as { path?: unknown; edits?: unknown };
	const fp = typeof args.path === "string" ? args.path : "";
	const details = (m.result as { details?: { patch?: unknown } } | undefined)?.details;
	const patchDiff = typeof details?.patch === "string" ? parsePatchToDiff(details.patch) : null;
	const edits = Array.isArray(args.edits)
		? args.edits.filter((e): e is { oldText?: unknown; newText?: unknown } => typeof e === "object" && e !== null)
		: [];
	const oldCombined = edits.map((e) => (typeof e.oldText === "string" ? e.oldText : "")).join("\n");
	const newCombined = edits.map((e) => (typeof e.newText === "string" ? e.newText : "")).join("\n");
	return diffMemberPreview(patchDiff ?? parseDiff(oldCombined, newCombined), fp, theme, rows, TOOL_STAT_APPLIED);
}

/** write 成员：覆盖已有文件给 diff，新建 / 超大文件 / 快照丢失时退回报行数。 */
function writeMemberPreview(m: GroupMember, theme: Theme, rows: number): string {
	// 归档/历史重建时结果已清、capArgs 又把 content 截到 512 字，再算行数或 diff 只会报错数。
	if (m.result === undefined) return "";
	const args = (m.args ?? {}) as { path?: unknown; content?: unknown };
	const fp = typeof args.path === "string" ? args.path : "";
	const content = typeof args.content === "string" ? args.content : "";
	const existed = writeExistedBefore.get(m.toolCallId) === true;
	const old = existed ? (writeOldContent.get(m.toolCallId) ?? "") : "";
	if (!existed || writeOversize.has(m.toolCallId) || old === content) {
		// 新建文件/无旧内容可对比：行数与独立路径的折叠尾巴同一个说法。
		return theme.fg("dim", toolStatLines(theme.bold(String(countLines(content)))));
	}
	return diffMemberPreview(parseDiff(old, content), fp, theme, rows, TOOL_STAT_WRITTEN);
}

/** The per-member result line for an expanded group's glance preview.
 *  展开态的行数预算随终端高度与成员数变化，所以预算由调用方算好传入。 */
function groupMemberPreview(m: GroupMember, theme: Theme, rows: number, cwd: string): string {
	if (m.status === "pending") {
		// 批内运行中的成员：尾窗对齐独立 bash 的实时预览（CC 固定 5 行尾巴），
		// 还没有输出可显时只留省略号，不把预览块撑成空行。
		if (!m.partialText) return theme.fg("dim", "…");
		const collected = collectNonEmptyLines(m.partialText, STREAM_PREVIEW_ROWS);
		if (collected.total === 0) return theme.fg("dim", "…");
		return collected.lines.map((l) => theme.fg("dim", l)).join("\n");
	}
	// 别的模块登记了预览拼法的工具（codemode）先问它，失败态也交给它自己画。
	const previewer = groupMemberPreviewers.get(m.toolName);
	if (previewer) return previewer(m, theme, rows, cwd);
	// edit/write 成功的结果正文是英文回执加诊断，展开组里换成增删统计与 diff 行；
	// 出错照旧走下面的原文回显（失败原因不能丢）。
	if (m.status === "success") {
		if (m.toolName === "edit") return editMemberPreview(m, theme, rows);
		if (m.toolName === "write") return writeMemberPreview(m, theme, rows);
	}
	const out = resultText(m.result);
	if (!out) return "";
	// Head-first, same direction as the standalone completed result: collect ALL
	// non-empty lines and let renderTruncatedContent cut the head budget. 旧版把
	// rows 传进了 collectNonEmptyLines 的尾窗参数，展开看到的是输出末尾几行。
	//
	// This path renders to a plain string (the leader composes one block), so no
	// render width reaches it; budget against the terminal width read from stdout,
	// which bounds a minified line to a few wrapped rows instead of hundreds.
	const collected = collectNonEmptyLines(out);
	return renderTruncatedContent(collected.lines.join("\n"), groupPreviewWidth(), rows, theme, (l) =>
		theme.fg("dim", l),
	);
}

function renderGroupCall(toolCallId: string, theme: Theme, ctx: RenderContext): string | undefined {
	// Capture this tool's invalidate on EVERY render, before the group-existence
	// checks: a tool that currently renders standalone may become a group leader
	// when a later member joins, and invalidateGroups() then needs its invalidate
	// to promote it.
	registerGroupInvalidator(toolCallId, ctx.invalidate);
	if (isHiddenGroupMember(toolCallId)) return "";
	const info = getGroupRenderInfo(toolCallId, ctx.expanded);
	if (!info) return undefined;
	const palette = getPalette(theme);
	if (info.phase === "collapsed") {
		return renderCollapsedSummary(info, theme, palette, displayPathFor(ctx));
	}
	// Expanded phase: the leader's renderCall draws the WHOLE group — glance lines
	// plus each member's result preview. renderResult returns "" so the group is
	// not drawn twice (pi runs renderCall and renderResult unconditionally).
	// 只在 ctrl+o 展开时到这里，行预算按终端可用高度铺满。
	invalidateOnGeometryChange(ctx);
	const rows = expandedPreviewBudget(info.group.members.length);
	return renderGroupPreview(info, theme, displayPathFor(ctx), (m) => groupMemberPreview(m, theme, rows, ctx.cwd));
}

function renderGroupResult(toolCallId: string, ctx: RenderContext): string | undefined {
	registerGroupInvalidator(toolCallId, ctx.invalidate);
	if (isHiddenGroupMember(toolCallId)) return "";
	if (!getGroupRenderInfo(toolCallId, ctx.expanded)) return undefined;
	// The whole group (collapsed summary or expanded preview) is rendered by
	// renderGroupCall; renderResult must add nothing or the group is doubled.
	return "";
}

/**
 * 外部渲染器（codemode）接入分组的调用槽：命中分组时返回组组件（leader 画整组，
 * 隐藏成员画 0 行），没分组时返回 undefined 交回工具自己的渲染。
 */
export function groupCallComponent(ctx: RenderContext, theme: Theme): Component | undefined {
	const grouped = renderGroupCall(ctx.toolCallId, theme, ctx);
	return grouped === undefined ? undefined : groupComponent(ctx, theme, grouped);
}

/** 同上，结果槽：命中分组时返回空组件（整组已经由 leader 的调用槽画完了）。 */
export function groupResultComponent(ctx: RenderContext): Component | undefined {
	const grouped = renderGroupResult(ctx.toolCallId, ctx);
	return grouped === undefined ? undefined : cachedText(ctx.lastComponent, grouped);
}

// ---------------------------------------------------------------------------
// Tool registrations
// ---------------------------------------------------------------------------

/**
 * 每个工具都以 defaultActive: false 注册：本包替换的是渲染，不是工具选择。
 * 若不这样，注册即激活会把 settings 里已经关掉的内置工具重新塞回模型的工具集，
 * 让 defaultTools / --tools 失效。激活与否交给宿主，保持唯一真源。
 */
export function registerBuiltins(pi: ExtensionAPI): void {
	const cwd = process.cwd();

	// --- read ---------------------------------------------------------------

	const readTool = createReadToolDefinition(cwd);
	pi.registerTool({
		name: "read",
		label: "read",
		defaultActive: false,
		description: readTool.description,
		// Forward the builtin's system-prompt contributions: without them the
		// "Available tools" snippet and the read guidelines vanish from the default
		// system prompt when we override the tool.
		promptSnippet: readTool.promptSnippet,
		promptGuidelines: readTool.promptGuidelines,
		parameters: readTool.parameters,
		renderShell: "self",
		// 5th param ctx carries the session env + runtime cwd; create with ctx.cwd
		// so resume / foreign-cwd sessions execute in the right directory. Forward
		// the host's settings-derived options too.
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const { autoResizeImages } = hostToolSettings(ctx.cwd);
			return createReadToolDefinition(ctx.cwd, { autoResizeImages }).execute(toolCallId, params, signal, onUpdate, ctx);
		},
		renderCall(args, theme, ctx) {
			const c = ctx as unknown as RenderContext;
			const grouped = renderGroupCall(c.toolCallId, theme, c);
			if (grouped !== undefined) return groupComponent(c, theme, grouped);
			// 折叠态这一行归结果槽（它带得上结果摘要），调用头让位成 0 行。
			if (resultOwnsRow(c)) return makeText(c.lastComponent, "");
			const summary = summaryPath(c, args);
			return makeText(c.lastComponent, toolHeader(TOOL_LABEL_READ, summary, theme, statusDot(c, theme)));
		},
		renderResult(result, { expanded, isPartial }, theme, ctx) {
			const c = ctx as unknown as RenderContext;
			const grouped = renderGroupResult(c.toolCallId, c);
			if (grouped !== undefined) return cachedText(c.lastComponent, grouped);
			const summary = summaryPath(c, c.args);
			if (isPartial) {
				// 折叠态只留调用头那一行（状态点正在闪），进度文本不占第二行。
				return expanded
					? cachedText(c.lastComponent, withResultLead(theme, theme.fg("dim", TOOL_PROGRESS_READ)))
					: makeText(c.lastComponent, "");
			}
			// CC FileReadTool: red error text on failure. 折叠时错误文本并进同一行，
			// 全文留给 ctrl+o。
			if (c.isError) {
				const msg = resultText(result) || TOOL_ERR_READ;
				return expanded
					? cachedText(c.lastComponent, withResultLead(theme, theme.fg("error", msg)))
					: collapsedRow(c, theme, TOOL_LABEL_READ, summary, theme.fg("error", flattenError(msg)));
			}
			// Image results carry no text (CC: "[Image data detected and sent to Claude]").
			if (resultHasImage(result) && !resultText(result)) {
				return expanded
					? cachedText(c.lastComponent, withResultLead(theme, theme.fg("dim", TOOL_IMAGE_DETECTED)))
					: collapsedRow(c, theme, TOOL_LABEL_READ, summary, theme.fg("dim", TOOL_IMAGE_DETECTED));
			}
			const content = resultText(result);
			// pi appends a continuation notice when a user-supplied `limit` stopped
			// early ("[N more lines in file. Use offset=N to continue.]"). Strip it
			// before counting and previewing, or the notice inflates "Read N lines".
			const MORE_LINES_TRAILER = /\n\n\[\d+ more lines in file\. Use offset=\d+ to continue\.\]$/;
			const visibleContent = content.replace(MORE_LINES_TRAILER, "");
			const details = (result as { details?: { truncation?: { truncated?: boolean; totalLines?: number } } }).details;
			// CC FileReadTool: "Read N lines" (N bold). When pi truncates, the real
			// total lives in details.truncation.totalLines.
			const total =
				details?.truncation?.truncated && typeof details.truncation.totalLines === "number"
					? details.truncation.totalLines
					: countLines(visibleContent);
			const stat = toolStatRead(theme.bold(String(total)));
			let text = stat;
			if (details?.truncation?.truncated) text += theme.fg("warning", TOOL_TRUNCATED_SUFFIX);
			if (!expanded) {
				// 头部已经说了「读取」，行内摘要只留量词，不重复动词。
				let tail = toolStatLines(theme.bold(String(total)));
				if (details?.truncation?.truncated) tail += theme.fg("warning", TOOL_TRUNCATED_SUFFIX);
				return collapsedRow(c, theme, TOOL_LABEL_READ, summary, tail);
			}
			const lines = visibleContent.split("\n");
			return expandedStatBody(c, theme, `read\u0000${text}`, text, lines);
		},
	});

	// --- bash ---------------------------------------------------------------

	const bashTool = createBashToolDefinition(cwd);
	pi.registerTool({
		name: "bash",
		label: "bash",
		defaultActive: false,
		description: bashTool.description,
		promptSnippet: bashTool.promptSnippet, // forward the builtin's system-prompt contributions.
		promptGuidelines: bashTool.promptGuidelines,
		parameters: bashTool.parameters,
		renderShell: "self",
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			// The host creates bash with {commandPrefix, shellPath}; rebuilding it bare
			// here would silently drop both.
			const { commandPrefix, shellPath } = hostToolSettings(ctx.cwd);
			return createBashToolDefinition(ctx.cwd, { commandPrefix, shellPath }).execute(
				toolCallId,
				params,
				signal,
				onUpdate,
				ctx,
			);
		},
		renderCall(args, theme, ctx) {
			const c = ctx as unknown as RenderContext;
			const grouped = renderGroupCall(c.toolCallId, theme, c);
			if (grouped !== undefined) return groupComponent(c, theme, grouped);
			// 折叠态这一行归结果槽，调用头让位；流式期间结果槽不占行，靠下面的
			// live 计数在头部行里报进度。
			if (resultOwnsRow(c)) return makeText(c.lastComponent, "");
			const summary = summaryBash(args);
			const header = toolHeader(TOOL_LABEL_BASH, summary, theme, statusDot(c, theme));
			return makeText(c.lastComponent, header + liveLineCountTrailing(c, theme));
		},
		renderResult(result, { expanded, isPartial }, theme, ctx) {
			const c = ctx as unknown as RenderContext;
			const grouped = renderGroupResult(c.toolCallId, c);
			if (grouped !== undefined) return cachedText(c.lastComponent, grouped);
			const output = resultText(result);
			const summary = summaryBash(c.args);

			// Live preview while streaming: CC ShellProgressMessage keeps a fixed 5-row
			// TAIL window — tailing is the point while output is still arriving. Only
			// the completed view flips to head-first. 折叠态不画输出：调用头的
			// `（N 行）` 就是进度，计数仍要算出来写进 state。
			if (isPartial) {
				const collected = extraDetail
					? collectNonEmptyLines(output)
					: collectNonEmptyLines(output, STREAM_PREVIEW_ROWS);
				setLiveLineCount(c, collected.total);
				if (!expanded) return makeText(c.lastComponent, "");
				// CC verbose streams the whole text too; only the non-verbose path keeps
				// the 5-row tail window. extra detail matches that (head-first, full
				// text) with MAX_RENDER_LINES as a visual-row ceiling.
				if (collected.total === 0) {
					return cachedText(c.lastComponent, withResultLead(theme, theme.fg("dim", TOOL_PROGRESS_BASH)));
				}
				// Budget the tail in VISUAL rows too: 5 logical lines of minified output
				// is still hundreds of rows. Built at render time because the row budget
				// needs the width.
				const key = `stream\u0000${extraDetail}\u0000${collected.total}\u0000${collected.lines.join("\n")}`;
				return widthBudgetedBody(c.lastComponent, theme, key, (contentWidth) => {
					if (extraDetail) {
						const body = renderTruncatedContent(
							collected.lines.join("\n"),
							contentWidth,
							MAX_RENDER_LINES,
							theme,
							(l) => theme.fg("dim", l),
						);
						return `${theme.fg("dim", TOOL_PROGRESS_BASH)}\n${body}`;
					}
					const tail = tailVisualRows(collected.lines, contentWidth, STREAM_PREVIEW_ROWS, (l) => theme.fg("dim", l));
					return `${theme.fg("dim", TOOL_PROGRESS_BASH)}\n${tail}`;
				});
			}

			// Completed.
			const collected = collectNonEmptyLines(output);
			// Failure is signalled structurally: pi's bash tool throws on exit≠0, so
			// the harness sets isError. Only then parse the code out of the appended
			// "Command exited with code N" status (last occurrence — the command's own
			// output may contain the same string). A successful command that merely
			// prints "exit code: 5" must not be painted as failed.
			const failed = c.isError;
			let exitCode: number | null = null;
			if (failed) {
				const exitMatches = [...output.matchAll(/Command exited with code (\d+)/g)];
				exitCode = exitMatches.length > 0 ? Number.parseInt(exitMatches[exitMatches.length - 1]![1]!, 10) : null;
			}

			// CC BashToolResultMessage: status line only when there is no output (or
			// on failure); with output, just the output. No output → dim "(No output)".
			if (collected.total === 0) {
				const status = failed
					? theme.fg("error", exitCode !== null ? toolExitCode(exitCode) : TOOL_ERR_GENERIC)
					: theme.fg("dim", TOOL_NO_OUTPUT);
				return expanded
					? cachedText(c.lastComponent, withResultLead(theme, status))
					: collapsedRow(c, theme, TOOL_LABEL_BASH, summary, status);
			}

			// Completed with output — 折叠态只报行数，正文不进这一行；展开态才按
			// CC OutputLine → renderTruncatedContent 画 head-first 可视行 +
			// `… 还有 N 行`（CC `shouldShowFull` 跳过截断）。
			const status = failed ? theme.fg("error", exitCode !== null ? toolExitCode(exitCode) : TOOL_ERR_GENERIC) : "";
			if (expanded) {
				// pi already caps bash stdout at 2000 lines / 50KB, but a minified line
				// still wraps to hundreds of rows, so the expanded view keeps a generous
				// ceiling.
				const key = `expanded\u0000${failed}\u0000${exitCode}\u0000${output}`;
				return widthBudgetedBody(c.lastComponent, theme, key, (contentWidth) => {
					const body = renderTruncatedContent(
						collected.lines.join("\n"),
						contentWidth,
						MAX_RENDER_LINES,
						theme,
						(l) => l,
					);
					return status ? `${status}\n${body}` : body;
				});
			}
			// 折叠行：`⏺ 执行(cmd)  12 行输出`，失败时带上退出码并染成错误色。
			const rowStat = toolStatBash(theme.bold(String(collected.total)), exitCode);
			const rowTail = failed ? theme.fg("error", rowStat) : theme.fg("dim", rowStat);
			return collapsedRow(c, theme, TOOL_LABEL_BASH, summary, rowTail);
		},
	});

	// --- grep (CC userFacingName: "Search") ----------------------------------

	const grepTool = createGrepToolDefinition(cwd);
	pi.registerTool({
		name: "grep",
		label: "grep",
		defaultActive: false,
		description: grepTool.description,
		promptSnippet: grepTool.promptSnippet, // forward the builtin's system-prompt contributions.
		promptGuidelines: grepTool.promptGuidelines,
		parameters: grepTool.parameters,
		renderShell: "self",
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			return createGrepToolDefinition(ctx.cwd).execute(toolCallId, params, signal, onUpdate, ctx);
		},
		renderCall(args, theme, ctx) {
			const c = ctx as unknown as RenderContext;
			const grouped = renderGroupCall(c.toolCallId, theme, c);
			if (grouped !== undefined) return groupComponent(c, theme, grouped);
			if (resultOwnsRow(c)) return makeText(c.lastComponent, "");
			// CC GrepTool: `模式："foo"，路径："src"`。展开态不截断；折叠行按宽度让位。
			const summary = summaryGrep(args);
			return makeText(c.lastComponent, toolHeader(TOOL_LABEL_SEARCH, summary, theme, statusDot(c, theme)));
		},
		renderResult(result, { expanded, isPartial }, theme, ctx) {
			const c = ctx as unknown as RenderContext;
			const grouped = renderGroupResult(c.toolCallId, c);
			if (grouped !== undefined) return cachedText(c.lastComponent, grouped);
			const summary = summaryGrep(c.args);
			if (isPartial) {
				return expanded
					? cachedText(c.lastComponent, withResultLead(theme, theme.fg("dim", TOOL_PROGRESS_SEARCH)))
					: makeText(c.lastComponent, "");
			}
			if (c.isError) {
				const msg = resultText(result) || TOOL_ERR_SEARCH;
				return expanded
					? cachedText(c.lastComponent, withResultLead(theme, theme.fg("error", msg)))
					: collapsedRow(c, theme, TOOL_LABEL_SEARCH, summary, theme.fg("error", flattenError(msg)));
			}
			// Drop the `[N matches limit reached…]` trailer before counting, or every
			// at-limit stat is one file too high.
			const raw = stripNoticesTrailer(resultText(result));
			if (!raw || isEmptySentinel(raw)) {
				return expanded
					? cachedText(c.lastComponent, withResultLead(theme, theme.fg("muted", TOOL_EMPTY_GREP)))
					: collapsedRow(c, theme, TOOL_LABEL_SEARCH, summary, theme.fg("muted", TOOL_EMPTY_GREP));
			}
			const matches = raw.split("\n").filter((l) => l.trim().length > 0);
			// CC GrepTool: "Found N files" (N = unique files, bold).
			const files = countGrepFiles(matches);
			const stat = toolStatFoundFiles(theme.bold(String(files)));
			if (!expanded) return collapsedRow(c, theme, TOOL_LABEL_SEARCH, summary, stat);
			return expandedStatBody(c, theme, `grep\u0000${stat}`, stat, matches);
		},
	});

	// --- find ---------------------------------------------------------------

	const findTool = createFindToolDefinition(cwd);
	pi.registerTool({
		name: "find",
		label: "find",
		defaultActive: false,
		description: findTool.description,
		promptSnippet: findTool.promptSnippet, // forward the builtin's system-prompt contributions.
		promptGuidelines: findTool.promptGuidelines,
		parameters: findTool.parameters,
		renderShell: "self",
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			return createFindToolDefinition(ctx.cwd).execute(toolCallId, params, signal, onUpdate, ctx);
		},
		renderCall(args, theme, ctx) {
			const c = ctx as unknown as RenderContext;
			const grouped = renderGroupCall(c.toolCallId, theme, c);
			if (grouped !== undefined) return groupComponent(c, theme, grouped);
			if (resultOwnsRow(c)) return makeText(c.lastComponent, "");
			const summary = summaryFind(args);
			return makeText(c.lastComponent, toolHeader(TOOL_LABEL_FIND, summary, theme, statusDot(c, theme)));
		},
		renderResult(result, { expanded, isPartial }, theme, ctx) {
			const c = ctx as unknown as RenderContext;
			const grouped = renderGroupResult(c.toolCallId, c);
			if (grouped !== undefined) return cachedText(c.lastComponent, grouped);
			const summary = summaryFind(c.args);
			if (isPartial) {
				return expanded
					? cachedText(c.lastComponent, withResultLead(theme, theme.fg("dim", TOOL_PROGRESS_FIND)))
					: makeText(c.lastComponent, "");
			}
			if (c.isError) {
				const msg = resultText(result) || TOOL_ERR_FIND;
				return expanded
					? cachedText(c.lastComponent, withResultLead(theme, theme.fg("error", msg)))
					: collapsedRow(c, theme, TOOL_LABEL_FIND, summary, theme.fg("error", flattenError(msg)));
			}
			// The `[N results limit reached…]` trailer is not a file list entry.
			const raw = stripNoticesTrailer(resultText(result));
			if (!raw || isEmptySentinel(raw)) {
				return expanded
					? cachedText(c.lastComponent, withResultLead(theme, theme.fg("muted", TOOL_EMPTY_FIND)))
					: collapsedRow(c, theme, TOOL_LABEL_FIND, summary, theme.fg("muted", TOOL_EMPTY_FIND));
			}
			const items = raw.split("\n").filter((l) => l.trim().length > 0);
			const stat = toolStatFiles(theme.bold(String(items.length)));
			if (!expanded) return collapsedRow(c, theme, TOOL_LABEL_FIND, summary, stat);
			return expandedStatBody(c, theme, `find\u0000${stat}`, stat, items);
		},
	});

	// --- ls -----------------------------------------------------------------

	const lsTool = createLsToolDefinition(cwd);
	pi.registerTool({
		name: "ls",
		label: "ls",
		defaultActive: false,
		description: lsTool.description,
		promptSnippet: lsTool.promptSnippet, // forward the builtin's system-prompt contributions.
		promptGuidelines: lsTool.promptGuidelines,
		parameters: lsTool.parameters,
		renderShell: "self",
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			return createLsToolDefinition(ctx.cwd).execute(toolCallId, params, signal, onUpdate, ctx);
		},
		renderCall(args, theme, ctx) {
			const c = ctx as unknown as RenderContext;
			const grouped = renderGroupCall(c.toolCallId, theme, c);
			if (grouped !== undefined) return groupComponent(c, theme, grouped);
			if (resultOwnsRow(c)) return makeText(c.lastComponent, "");
			const summary = summaryLs(c, args);
			return makeText(c.lastComponent, toolHeader(TOOL_LABEL_LIST, summary, theme, statusDot(c, theme)));
		},
		renderResult(result, { expanded, isPartial }, theme, ctx) {
			const c = ctx as unknown as RenderContext;
			const grouped = renderGroupResult(c.toolCallId, c);
			if (grouped !== undefined) return cachedText(c.lastComponent, grouped);
			const summary = summaryLs(c, c.args);
			if (isPartial) {
				return expanded
					? cachedText(c.lastComponent, withResultLead(theme, theme.fg("dim", TOOL_PROGRESS_LIST)))
					: makeText(c.lastComponent, "");
			}
			if (c.isError) {
				const msg = resultText(result) || TOOL_ERR_LIST;
				return expanded
					? cachedText(c.lastComponent, withResultLead(theme, theme.fg("error", msg)))
					: collapsedRow(c, theme, TOOL_LABEL_LIST, summary, theme.fg("error", flattenError(msg)));
			}
			// The `[N entries limit reached…]` trailer is not a directory entry.
			const raw = stripNoticesTrailer(resultText(result));
			if (!raw || isEmptySentinel(raw)) {
				return expanded
					? cachedText(c.lastComponent, withResultLead(theme, theme.fg("muted", TOOL_EMPTY_LS)))
					: collapsedRow(c, theme, TOOL_LABEL_LIST, summary, theme.fg("muted", TOOL_EMPTY_LS));
			}
			const items = raw.split("\n").filter((l) => l.trim().length > 0);
			const stat = toolStatEntries(theme.bold(String(items.length)));
			if (!expanded) return collapsedRow(c, theme, TOOL_LABEL_LIST, summary, stat);
			return expandedStatBody(c, theme, `ls\u0000${stat}`, stat, items);
		},
	});

	// --- edit / write: diff rendering ---------------------------------------

	// 旧文件快照在模块层（见 boundSnapshots），展开组预览也读它；每个会话开始清空。
	pi.on("session_start", async () => {
		writeOldContent.clear();
		writeExistedBefore.clear();
		writeOversize.clear();
	});

	const writeTool = createWriteToolDefinition(cwd);
	pi.registerTool({
		name: "write",
		label: "write",
		defaultActive: false,
		description: writeTool.description,
		promptSnippet: writeTool.promptSnippet, // forward the builtin's system-prompt contributions.
		promptGuidelines: writeTool.promptGuidelines,
		parameters: writeTool.parameters,
		renderShell: "self",
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const fp = String(params.path ?? "");
			const fullPath = fp ? resolve(ctx.cwd, fp) : "";
			const existedBefore = !!fullPath && existsSync(fullPath);
			writeExistedBefore.set(toolCallId, existedBefore);
			writeOversize.delete(toolCallId);
			if (existedBefore && fullPath) {
				try {
					// Probe size before reading: a huge old file would otherwise stay resident
					// and feed parseDiff's superlinear intermediates.
					if (statSync(fullPath).size > MAX_DIFF_FILE_BYTES) {
						writeOversize.add(toolCallId);
						writeOldContent.set(toolCallId, "");
					} else {
						writeOldContent.set(toolCallId, readFileSync(fullPath, "utf-8"));
					}
				} catch {
					writeOldContent.set(toolCallId, "");
				}
			} else {
				writeOldContent.set(toolCallId, "");
			}
			boundSnapshots();
			return createWriteToolDefinition(ctx.cwd).execute(toolCallId, params, signal, onUpdate, ctx);
		},
		renderCall(args, theme, ctx) {
			const c = ctx as unknown as RenderContext;
			const grouped = renderGroupCall(c.toolCallId, theme, c);
			if (grouped !== undefined) return groupComponent(c, theme, grouped);
			registerEditDiagSlot(c);
			// 折叠态这一行归结果槽（它带得上增删统计），调用头让位成 0 行。
			if (resultOwnsRow(c)) return makeText(c.lastComponent, "");
			// CC's transcript header verb is Create for a new file and Update for an
			// overwrite (not the tool's userFacingName "Write"). Use the execute-time
			// snapshot when available; before execute, probe existsSync once per path —
			// the file has not been written yet, so the probe is the true pre-write
			// state. After /resume the snapshot is gone and the file exists either way,
			// so fall back to the neutral "Write" instead of guessing.
			const fp = String(args?.path ?? "");
			const known = writeExistedBefore.get(c.toolCallId);
			let verb: string;
			if (known !== undefined) {
				verb = known ? TOOL_LABEL_UPDATE : TOOL_LABEL_CREATE;
			} else if (c.isPartial) {
				if (c.state._wverbPath !== fp) {
					c.state._wverbPath = fp;
					try {
						c.state._wverb = fp && existsSync(resolve(c.cwd, fp)) ? TOOL_LABEL_UPDATE : TOOL_LABEL_CREATE;
					} catch {
						c.state._wverb = TOOL_LABEL_WRITE;
					}
				}
				verb = String(c.state._wverb ?? TOOL_LABEL_WRITE);
			} else {
				verb = TOOL_LABEL_WRITE;
			}
			const summary = shortPath(c.cwd, fp);
			return makeText(c.lastComponent, toolHeader(verb, summary, theme, statusDot(c, theme)));
		},
		renderResult(result, { expanded, isPartial }, theme, ctx) {
			const c = ctx as unknown as RenderContext;
			const grouped = renderGroupResult(c.toolCallId, c);
			if (grouped !== undefined) return cachedText(c.lastComponent, grouped);
			if (isPartial) {
				return expanded
					? cachedText(c.lastComponent, withResultLead(theme, theme.fg("dim", TOOL_PROGRESS_WRITE)))
					: makeText(c.lastComponent, "");
			}

			// Three states: true = overwrite (diff), false = new file (preview),
			// undefined = snapshot lost (resume/compaction) — degrade to the stat line
			// instead of mis-rendering history as a new file.
			const existedEntry = writeExistedBefore.get(c.toolCallId);
			const existed = existedEntry === true;
			const old = existed ? (writeOldContent.get(c.toolCallId) ?? "") : "";

			const wargs = c.args as { path?: string; content?: string } | undefined;
			const fp = String(wargs?.path ?? "");
			const content = String(wargs?.content ?? "");
			const summary = shortPath(c.cwd, fp);

			if (c.isError) {
				// 折叠时错误文本并进同一行，全文留给 ctrl+o。
				const msg = resultText(result) || TOOL_ERR_GENERIC;
				return expanded
					? cachedText(c.lastComponent, withResultLead(theme, theme.fg("error", msg)))
					: collapsedRow(c, theme, TOOL_LABEL_WRITE, summary, theme.fg("error", flattenError(msg)));
			}

			// 折叠态一次 write 只占一行：`⏺ 新建/更新(path)  N 行`，覆盖时是增删统计。
			// diff 正文不进这一行，所以只为拿量词才算快照与 diff。
			if (!expanded) {
				const label = existedEntry === undefined ? TOOL_LABEL_WRITE : existed ? TOOL_LABEL_UPDATE : TOOL_LABEL_CREATE;
				if (existedEntry === undefined || writeOversize.has(c.toolCallId)) {
					const stat = toolStatLines(theme.bold(String(countLines(content))));
					return collapsedRow(c, theme, label, summary, editTailWithDiagnostics(c, stat));
				}
				setDiffPalette(getPalette(theme));
				const rowDiff = parseDiff(old, content);
				const rowStat = renderDiffStatLine(rowDiff.added, rowDiff.removed) || TOOL_STAT_WRITTEN;
				return collapsedRow(c, theme, label, summary, editTailWithDiagnostics(c, rowStat));
			}

			if (existedEntry === undefined) {
				const lineCount = countLines(content);
				const head = toolStatWrote(theme.bold(String(lineCount)), theme.bold(summary));
				return cachedText(c.lastComponent, withResultLead(theme, head));
			}

			// The old file was too big to snapshot; skip the diff and report the line
			// count, matching CC's "Wrote N lines to <path>".
			if (writeOversize.has(c.toolCallId)) {
				const lineCount = countLines(content);
				const head = toolStatWrote(theme.bold(String(lineCount)), theme.bold(summary));
				return cachedText(c.lastComponent, withResultLead(theme, head));
			}

			const palette = getPalette(theme);
			setDiffPalette(palette);
			const diff = parseDiff(old, content);
			const lang = diffLanguage(fp);
			const stat = renderDiffStatLine(diff.added, diff.removed);
			const key = `write:${c.toolCallId}:${old.length}:${content.length}:${expanded ? 1 : 0}`;

			// Existing file (or expanded new file): diff card. CC puts stat and diff
			// body in one MessageResponse — body indents to column 5.
			// Render with the palette the card passes in (the ACTIVE one), not the
			// closure capture: on theme change pi invalidates without re-running
			// renderResult, so a captured palette would go stale.
			const build = (width: number, pal: ResolvedPalette): string[] => {
				const lead = wrapResultBody(withResultLead(theme, stat || TOOL_STAT_WRITTEN), width, RESULT_CONTENT_COL);
				if (old === content) return lead;
				const options = {
					maxLines: expanded ? MAX_RENDER_LINES : MAX_PREVIEW_LINES,
					language: lang,
					highlight: shikiHighlighter(),
				};
				const bodyWidth = Math.max(1, width - RESULT_INDENT.length);
				const body = shouldUseSplit(diff, bodyWidth)
					? renderSplit(pal, diff, bodyWidth, options)
					: renderUnified(pal, diff, bodyWidth, options);
				return [...lead, ...body.map((l) => `${RESULT_INDENT}${l}`)];
			};
			const last = c.lastComponent as DiffCardComponent | undefined;
			if (last instanceof DiffCardComponent && last.diffKey === key) {
				last.setBuild(build);
				return last;
			}
			const card = new DiffCardComponent(build);
			card.diffKey = key;
			if (old !== content) {
				c.state._wdk = key;
				// Warm the exact per-side strings the renderer will query (both layouts),
				// not the whole-file content, which no renderer ever looks up.
				void warmDiffHighlight(diff, {
					maxLines: expanded ? MAX_RENDER_LINES : MAX_PREVIEW_LINES,
					language: lang,
					theme: shikiThemeForPalette(palette),
				}).then(() => {
					if (c.state._wdk !== key) return;
					card.invalidate();
					c.invalidate();
				});
			}
			return card;
		},
	});

	const editTool = createEditToolDefinition(cwd);
	pi.registerTool({
		name: "edit",
		label: "edit",
		defaultActive: false,
		description: editTool.description,
		promptSnippet: editTool.promptSnippet, // forward the builtin's system-prompt contributions.
		promptGuidelines: editTool.promptGuidelines,
		parameters: editTool.parameters,
		// Forward pi's prepareArguments: it coerces edits sent as a JSON string
		// (Opus 4.6 / GLM-5.1) into an array and lifts legacy top-level
		// oldText/newText into edits[]; without it those shapes fail schema
		// validation before execute runs.
		prepareArguments: editTool.prepareArguments,
		renderShell: "self",
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			return createEditToolDefinition(ctx.cwd).execute(toolCallId, params, signal, onUpdate, ctx);
		},
		renderCall(args, theme, ctx) {
			const c = ctx as unknown as RenderContext;
			const grouped = renderGroupCall(c.toolCallId, theme, c);
			if (grouped !== undefined) return groupComponent(c, theme, grouped);
			registerEditDiagSlot(c);
			// 折叠态这一行归结果槽，调用头让位成 0 行。
			if (resultOwnsRow(c)) return makeText(c.lastComponent, "");
			const fp = String(args?.path ?? "");
			// CC's edit header verb is Update (FileEditTool userFacingName), never
			// "Edit". Just the path, no edits-count suffix.
			const summary = shortPath(c.cwd, fp);
			return makeText(c.lastComponent, toolHeader(TOOL_LABEL_UPDATE, summary, theme, statusDot(c, theme)));
		},
		renderResult(result, { expanded, isPartial }, theme, ctx) {
			const c = ctx as unknown as RenderContext;
			const grouped = renderGroupResult(c.toolCallId, c);
			if (grouped !== undefined) return cachedText(c.lastComponent, grouped);
			if (isPartial) {
				return expanded
					? cachedText(c.lastComponent, withResultLead(theme, theme.fg("dim", TOOL_PROGRESS_EDIT)))
					: makeText(c.lastComponent, "");
			}

			const eargs = c.args as { path?: string; edits?: Array<{ oldText: string; newText: string }> } | undefined;
			const fp = String(eargs?.path ?? "");
			if (c.isError) {
				// 折叠时错误文本并进同一行：失败原因不能被折叠掉。
				const msg = resultText(result) || TOOL_ERR_GENERIC;
				return expanded
					? cachedText(c.lastComponent, withResultLead(theme, theme.fg("error", msg)))
					: collapsedRow(c, theme, TOOL_LABEL_UPDATE, shortPath(c.cwd, fp), theme.fg("error", flattenError(msg)));
			}
			const edits = eargs?.edits ?? [];
			const palette = getPalette(theme);
			setDiffPalette(palette);
			// Prefer pi's real unified patch (result.details.patch against the actual
			// file): true line numbers and real context. Concatenating edits[] is only
			// the fallback for history entries that predate details.
			const details = (result as { details?: { patch?: string } }).details;
			const patchDiff = typeof details?.patch === "string" ? parsePatchToDiff(details.patch) : null;
			const oldCombined = edits.map((e) => e.oldText).join("\n");
			const newCombined = edits.map((e) => e.newText).join("\n");
			const diff = patchDiff ?? parseDiff(oldCombined, newCombined);
			const lang = diffLanguage(fp);
			const stat = renderDiffStatLine(diff.added, diff.removed);
			// 折叠态只占一行：`⏺ 更新(path)  新增 N 行，删除 M 行`，diff 正文留给 ctrl+o。
			if (!expanded) {
				const rowStat = editTailWithDiagnostics(c, stat || TOOL_STAT_APPLIED);
				return collapsedRow(c, theme, TOOL_LABEL_UPDATE, shortPath(c.cwd, fp), rowStat);
			}
			const key = `edit:${c.toolCallId}:${fp}:${patchDiff ? `p${details!.patch!.length}` : `e${edits.length}:${oldCombined.length}:${newCombined.length}`}:${expanded ? 1 : 0}`;

			// CC FileEditToolUpdatedMessage: stat + StructuredDiffList in one
			// MessageResponse — body indents to column 5. Use the card-supplied active
			// palette, not the closure capture (same reason as the write card above).
			const build = (width: number, pal: ResolvedPalette): string[] => {
				const lead = wrapResultBody(withResultLead(theme, stat || TOOL_STAT_APPLIED), width, RESULT_CONTENT_COL);
				if (diff.lines.length === 0) return lead;
				const options = {
					maxLines: expanded ? MAX_RENDER_LINES : MAX_PREVIEW_LINES,
					language: lang,
					highlight: shikiHighlighter(),
				};
				const bodyWidth = Math.max(1, width - RESULT_INDENT.length);
				const body = shouldUseSplit(diff, bodyWidth)
					? renderSplit(pal, diff, bodyWidth, options)
					: renderUnified(pal, diff, bodyWidth, options);
				return [...lead, ...body.map((l) => `${RESULT_INDENT}${l}`)];
			};
			const last = c.lastComponent as DiffCardComponent | undefined;
			if (last instanceof DiffCardComponent && last.diffKey === key) {
				last.setBuild(build);
				return last;
			}
			const card = new DiffCardComponent(build);
			card.diffKey = key;
			if (diff.lines.length > 0) {
				c.state._edk = key;
				// Warm the per-side strings the renderer queries, not the joined new
				// side under a string no renderer looks up.
				void warmDiffHighlight(diff, {
					maxLines: expanded ? MAX_RENDER_LINES : MAX_PREVIEW_LINES,
					language: lang,
					theme: shikiThemeForPalette(palette),
				}).then(() => {
					if (c.state._edk !== key) return;
					card.invalidate();
					c.invalidate();
				});
			}
			return card;
		},
	});
}
