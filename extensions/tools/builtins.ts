/**
 * Builtin tool rendering (read/bash/grep/find/ls/edit/write), CC-aligned.
 *
 * execute delegates to pi's builtin tool factories; renderCall/renderResult
 * produce CC-style rows: `⏺ BoldName(detail)` call headers and `⎿`-prefixed
 * result bodies. Group-aware (non-leader members render zero lines via a
 * self-shell; see grouping.ts). Live preview for streaming bash.
 *
 * CC sources for the shapes below:
 * - Call row: [dot][bold name][(detail)] (AssistantToolUseMessage)
 * - Dot state: blinking dim while running, green success, red error
 *   (ToolUseLoader, 600ms blink)
 * - Bash detail: 2 lines / 160 chars (BashTool/UI)
 * - Bash result: status line only when there is no output (or on failure);
 *   no output → dim "(No output)"
 * - Result preview budget is in VISUAL rows (post-wrap), head-first, with a
 *   `… +N lines (ctrl+o to expand)` footer; input is sliced to
 *   `rows × wrapWidth × 4` before wrapping (terminal.ts renderTruncatedContent).
 *   Streaming keeps a 5-row TAIL window instead (ShellProgressMessage).
 * - Edit/Write stat: "Added N lines, Removed M lines", numbers bold
 * - Read/Grep collapsed: "Read N lines" / "Found N files", numbers bold
 * - Write new file: "Wrote N lines to <path>" + first 10 lines highlighted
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
	HINT_CTRL_O_EXPAND,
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
	toolStatEntries,
	toolStatFiles,
	toolStatFoundFiles,
	toolStatRead,
	toolStatWrote,
} from "../messages.js";
import { italic, type ResolvedPalette, resolvePalette } from "../palette.js";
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
	warmHighlightCache,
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
// of its call. Continuation lines indent to column 5.
const RESULT_LEAD = `  ⎿  `;
const RESULT_INDENT = " ".repeat(RESULT_LEAD.length);

// CC BashTool/UI: command header budget.
const MAX_COMMAND_DISPLAY_LINES = 2;
const MAX_COMMAND_DISPLAY_CHARS = 160;

// CC FileWriteTool/UI: new-file preview lines.
const WRITE_PREVIEW_LINES = 10;

// Cap the pre-write snapshot read: the write old-content path does a raw
// readFileSync with no ceiling, and parseDiff intermediates on a huge file are
// superlinear. Above this the diff degrades to "Wrote N lines".
const MAX_DIFF_FILE_BYTES = 1_048_576; // 1 MiB
// Bound the per-session snapshot maps so a long session with many writes does
// not keep one old-file copy per toolCallId forever.
const MAX_WRITE_SNAPSHOTS = 64;

// CC terminal.ts MAX_LINES_TO_SHOW = 3. The collapsed preview budget counts
// visual rows, head-first.
const PREVIEW_LINES = 3;
// extra detail ≈ CC's verbose: effectively no truncation, bounded only by pi's
// own 2000-row/50KB tool-layer truncation.
const EXTRA_DETAIL_LINES = 12000;

// CC ShellProgressMessage: the streaming preview is a fixed 5-row tail window.
// Completed results flip to head-first; only the live view tails, because
// tailing is the point while output is still arriving.
const STREAM_PREVIEW_ROWS = 5;

// The expanded-group glance body is composed into one string by the leader, so
// no render width reaches it. 80 columns only affects where a long row wraps,
// not the row budget itself.
const GROUP_PREVIEW_NOMINAL_WIDTH = 80;

let extraDetail = false;
export function setExtraDetail(v: boolean): void {
	extraDetail = v;
}

function previewLimit(): number {
	return extraDetail ? EXTRA_DETAIL_LINES : PREVIEW_LINES;
}

// ---------------------------------------------------------------------------
// Text helpers
// ---------------------------------------------------------------------------

function shortPath(cwd: string, filePath: string): string {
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

/** CC BashTool/UI — truncate to 2 lines, then 160 visible columns, with an
 *  ellipsis. Slicing by width, not code units, keeps CJK headers short and
 *  never splits a grapheme. */
function truncateCommand(command: string): string {
	const lines = command.split("\n");
	const needsLineTruncation = lines.length > MAX_COMMAND_DISPLAY_LINES;
	const needsCharTruncation = visibleWidth(command) > MAX_COMMAND_DISPLAY_CHARS;
	if (!needsLineTruncation && !needsCharTruncation) return command;
	let truncated = command;
	if (needsLineTruncation) {
		truncated = lines.slice(0, MAX_COMMAND_DISPLAY_LINES).join("\n");
	}
	truncated = truncated.trim();
	if (visibleWidth(truncated) > MAX_COMMAND_DISPLAY_CHARS) {
		// width-aware, grapheme-safe; ellipsis counts toward the budget.
		return truncateToWidth(truncated, MAX_COMMAND_DISPLAY_CHARS, "…");
	}
	return `${truncated}…`;
}

function summarizeText(text: string, max = 60): string {
	const flat = text.replace(/\s+/g, " ").trim();
	// 按终端列而不是码元截：中文一字占 2 列，按长度算会让摘要翻倍超宽。
	return visibleWidth(flat) > max ? truncateToWidth(flat, max, "…") : flat;
}

function resultText(result: unknown): string {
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
 * renderTruncatedContent — head-first visual-row preview with a `… +N lines
 * (ctrl+o to expand)` footer. `rows` is the visual-row budget; `wrapWidth` is
 * the content width (terminal width minus the gutter).
 */
function renderTruncatedContent(
	text: string,
	wrapWidth: number,
	rows: number,
	theme: Theme,
	styleLine: (line: string) => string,
	options: { expandHint?: boolean } = {},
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
		// `… +N lines` + `(ctrl+o to expand)`. The hint is suppressed inside
		// nested/virtual lists via expandHint:false.
		const hint = moreLines(estimated);
		const suffix = options.expandHint === false ? "" : ` ${italic(HINT_CTRL_O_EXPAND)}`;
		out += `\n${theme.fg("dim", hint)}${suffix}`;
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
function statusDot(ctx: RenderContext, theme: Theme): string {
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

// CC AssistantToolUseMessage — bold default-color name + (summary).
function toolHeader(tool: string, summary: string, theme: Theme, dot: string): string {
	const label = theme.bold(tool);
	const body = summary ? `${label}(${summary})` : label;
	return `${dot} ${body}`;
}

// ---------------------------------------------------------------------------
// Result prefix: `  ⎿  ` first line, 5-space continuation
// ---------------------------------------------------------------------------

function withResultLead(theme: Theme, text: string): string {
	const lead = theme.fg("dim", RESULT_LEAD);
	return `${lead}${text}`;
}

/** Prefix a multi-line body with the `⎿  ` lead, continuation lines indented
 *  to column 5 (CC MessageResponse: the whole response shares one gutter). */
function leadBody(theme: Theme, body: string): string {
	return `${theme.fg("dim", RESULT_LEAD)}${indentResultBody(body)}`;
}

/** Indent continuation lines to align after the `⎿  ` lead. */
function indentResultBody(text: string): string {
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
 * Wrap `text` (already prefixed: line 0 with the ⎿ lead, later lines with 5
 * spaces) to `width`, re-indenting word-wrap continuations to column `indent`.
 * The first `indent` visible columns of each logical line are treated as a
 * fixed gutter; only the content past them wraps, and continuation rows get a
 * plain `indent`-space gutter so they align under the content, not at column 0.
 */
function wrapResultBody(text: string, width: number, indent: number): string[] {
	const out: string[] = [];
	const maxWidth = Math.max(1, Math.floor(width));
	const pad = " ".repeat(indent);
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
// Group-aware render slots
// ---------------------------------------------------------------------------

type RenderContext = {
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
 * expanded view, so the ceiling is MAX_RENDER_LINES rather than previewLimit(),
 * and the ctrl+o hint is suppressed.
 */
function expandedStatBody(ctx: RenderContext, theme: Theme, key: string, stat: string, lines: string[]): Component {
	const joined = lines.join("\n");
	return widthBudgetedBody(
		ctx.lastComponent,
		theme,
		`${key}\u0000${joined.length}\u0000${joined.slice(0, 4096)}`,
		(contentWidth) => {
			const body = renderTruncatedContent(joined, contentWidth, MAX_RENDER_LINES, theme, (l) => theme.fg("dim", l), {
				expandHint: false,
			});
			return body === "" ? stat : `${stat}\n${body}`;
		},
	);
}

/** The per-member result line for an expanded group's glance preview. */
function groupMemberPreview(m: { status: string; result: unknown }, theme: Theme): string {
	if (m.status === "pending") return theme.fg("dim", "…");
	const out = resultText(m.result);
	if (!out) return "";
	// Head-first, same direction as the standalone completed result. The group body
	// is a nested list, so the ctrl+o hint is suppressed.
	//
	// This path renders to a plain string (the leader composes one block), so no
	// render width is available; budget against a nominal width, which bounds a
	// minified line to a few wrapped rows instead of hundreds.
	const collected = collectNonEmptyLines(out, previewLimit());
	return renderTruncatedContent(
		collected.lines.join("\n"),
		GROUP_PREVIEW_NOMINAL_WIDTH,
		previewLimit(),
		theme,
		(l) => theme.fg("dim", l),
		{ expandHint: false },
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
	return renderGroupPreview(info, theme, displayPathFor(ctx), (m) => groupMemberPreview(m, theme));
}

function renderGroupResult(toolCallId: string, ctx: RenderContext): string | undefined {
	registerGroupInvalidator(toolCallId, ctx.invalidate);
	if (isHiddenGroupMember(toolCallId)) return "";
	if (!getGroupRenderInfo(toolCallId, ctx.expanded)) return undefined;
	// The whole group (collapsed summary or expanded preview) is rendered by
	// renderGroupCall; renderResult must add nothing or the group is doubled.
	return "";
}

// ---------------------------------------------------------------------------
// Tool registrations
// ---------------------------------------------------------------------------

export function registerBuiltins(pi: ExtensionAPI): void {
	const cwd = process.cwd();

	// --- read ---------------------------------------------------------------

	const readTool = createReadToolDefinition(cwd);
	pi.registerTool({
		name: "read",
		label: "read",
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
			if (grouped !== undefined) return cachedText(c.lastComponent, grouped);
			const summary = shortPath(c.cwd, String(args?.path ?? ""));
			return makeText(c.lastComponent, toolHeader(TOOL_LABEL_READ, summary, theme, statusDot(c, theme)));
		},
		renderResult(result, { expanded, isPartial }, theme, ctx) {
			const c = ctx as unknown as RenderContext;
			const grouped = renderGroupResult(c.toolCallId, c);
			if (grouped !== undefined) return cachedText(c.lastComponent, grouped);
			if (isPartial) return cachedText(c.lastComponent, withResultLead(theme, theme.fg("dim", TOOL_PROGRESS_READ)));
			// CC FileReadTool: red error text on failure.
			if (c.isError) {
				return cachedText(
					c.lastComponent,
					withResultLead(theme, theme.fg("error", resultText(result) || TOOL_ERR_READ)),
				);
			}
			// Image results carry no text (CC: "[Image data detected and sent to Claude]").
			if (resultHasImage(result) && !resultText(result)) {
				return cachedText(c.lastComponent, withResultLead(theme, theme.fg("dim", TOOL_IMAGE_DETECTED)));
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
			if (!expanded) return cachedText(c.lastComponent, withResultLead(theme, text));
			const lines = visibleContent.split("\n");
			return expandedStatBody(c, theme, `read\u0000${text}`, text, lines);
		},
	});

	// --- bash ---------------------------------------------------------------

	const bashTool = createBashToolDefinition(cwd);
	pi.registerTool({
		name: "bash",
		label: "bash",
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
			if (grouped !== undefined) return cachedText(c.lastComponent, grouped);
			const summary = truncateCommand(String(args?.command ?? ""));
			const header = toolHeader(TOOL_LABEL_BASH, summary, theme, statusDot(c, theme));
			return makeText(c.lastComponent, header + liveLineCountTrailing(c, theme));
		},
		renderResult(result, { expanded, isPartial }, theme, ctx) {
			const c = ctx as unknown as RenderContext;
			const grouped = renderGroupResult(c.toolCallId, c);
			if (grouped !== undefined) return cachedText(c.lastComponent, grouped);
			const output = resultText(result);

			// Live preview while streaming: CC ShellProgressMessage keeps a fixed 5-row
			// TAIL window — tailing is the point while output is still arriving. Only
			// the completed view flips to head-first.
			if (isPartial) {
				// CC verbose streams the whole text too; only the non-verbose path keeps
				// the 5-row tail window. extra detail matches that (head-first, full
				// text) with MAX_RENDER_LINES as a visual-row ceiling.
				const collected = extraDetail
					? collectNonEmptyLines(output)
					: collectNonEmptyLines(output, STREAM_PREVIEW_ROWS);
				setLiveLineCount(c, collected.total);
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
							{
								expandHint: false,
							},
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
				return cachedText(c.lastComponent, withResultLead(theme, status));
			}

			// Completed with output — CC OutputLine → renderTruncatedContent:
			// head-first visual rows + `… +N lines (ctrl+o to expand)`. Expanded skips
			// truncation (CC `shouldShowFull`).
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
						{
							expandHint: false,
						},
					);
					return status ? `${status}\n${body}` : body;
				});
			}
			const key = `collapsed\u0000${failed}\u0000${exitCode}\u0000${previewLimit()}\u0000${output}`;
			return widthBudgetedBody(c.lastComponent, theme, key, (contentWidth) => {
				const body = renderTruncatedContent(collected.lines.join("\n"), contentWidth, previewLimit(), theme, (l) =>
					theme.fg("dim", l),
				);
				return status ? `${status}\n${body}` : body;
			});
		},
	});

	// --- grep (CC userFacingName: "Search") ----------------------------------

	const grepTool = createGrepToolDefinition(cwd);
	pi.registerTool({
		name: "grep",
		label: "grep",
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
			if (grouped !== undefined) return cachedText(c.lastComponent, grouped);
			// CC GrepTool: `模式："foo"，路径："src"`, pattern untruncated.
			let summary = callSummaryPattern(String(args?.pattern ?? ""));
			if (args?.path) summary += callSummaryPath(String(args.path));
			return makeText(c.lastComponent, toolHeader(TOOL_LABEL_SEARCH, summary, theme, statusDot(c, theme)));
		},
		renderResult(result, { expanded, isPartial }, theme, ctx) {
			const c = ctx as unknown as RenderContext;
			const grouped = renderGroupResult(c.toolCallId, c);
			if (grouped !== undefined) return cachedText(c.lastComponent, grouped);
			if (isPartial) return cachedText(c.lastComponent, withResultLead(theme, theme.fg("dim", TOOL_PROGRESS_SEARCH)));
			if (c.isError) {
				return cachedText(
					c.lastComponent,
					withResultLead(theme, theme.fg("error", resultText(result) || TOOL_ERR_SEARCH)),
				);
			}
			// Drop the `[N matches limit reached…]` trailer before counting, or every
			// at-limit stat is one file too high.
			const raw = stripNoticesTrailer(resultText(result));
			if (!raw || isEmptySentinel(raw)) {
				return cachedText(c.lastComponent, withResultLead(theme, theme.fg("muted", TOOL_EMPTY_GREP)));
			}
			const matches = raw.split("\n").filter((l) => l.trim().length > 0);
			// CC GrepTool: "Found N files" (N = unique files, bold).
			const files = countGrepFiles(matches);
			const stat = toolStatFoundFiles(theme.bold(String(files)));
			if (!expanded) return cachedText(c.lastComponent, withResultLead(theme, stat));
			return expandedStatBody(c, theme, `grep\u0000${stat}`, stat, matches);
		},
	});

	// --- find ---------------------------------------------------------------

	const findTool = createFindToolDefinition(cwd);
	pi.registerTool({
		name: "find",
		label: "find",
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
			if (grouped !== undefined) return cachedText(c.lastComponent, grouped);
			let summary = `"${summarizeText(String(args?.pattern ?? ""), 40)}"`;
			if (args?.path) summary += callSummaryInPath(String(args.path));
			return makeText(c.lastComponent, toolHeader(TOOL_LABEL_FIND, summary, theme, statusDot(c, theme)));
		},
		renderResult(result, { expanded, isPartial }, theme, ctx) {
			const c = ctx as unknown as RenderContext;
			const grouped = renderGroupResult(c.toolCallId, c);
			if (grouped !== undefined) return cachedText(c.lastComponent, grouped);
			if (isPartial) return cachedText(c.lastComponent, withResultLead(theme, theme.fg("dim", TOOL_PROGRESS_FIND)));
			if (c.isError) {
				return cachedText(
					c.lastComponent,
					withResultLead(theme, theme.fg("error", resultText(result) || TOOL_ERR_FIND)),
				);
			}
			// The `[N results limit reached…]` trailer is not a file list entry.
			const raw = stripNoticesTrailer(resultText(result));
			if (!raw || isEmptySentinel(raw)) {
				return cachedText(c.lastComponent, withResultLead(theme, theme.fg("muted", TOOL_EMPTY_FIND)));
			}
			const items = raw.split("\n").filter((l) => l.trim().length > 0);
			const stat = toolStatFiles(theme.bold(String(items.length)));
			if (!expanded) return cachedText(c.lastComponent, withResultLead(theme, stat));
			return expandedStatBody(c, theme, `find\u0000${stat}`, stat, items);
		},
	});

	// --- ls -----------------------------------------------------------------

	const lsTool = createLsToolDefinition(cwd);
	pi.registerTool({
		name: "ls",
		label: "ls",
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
			if (grouped !== undefined) return cachedText(c.lastComponent, grouped);
			const summary = shortPath(c.cwd, String(args?.path ?? "."));
			return makeText(c.lastComponent, toolHeader(TOOL_LABEL_LIST, summary, theme, statusDot(c, theme)));
		},
		renderResult(result, { expanded, isPartial }, theme, ctx) {
			const c = ctx as unknown as RenderContext;
			const grouped = renderGroupResult(c.toolCallId, c);
			if (grouped !== undefined) return cachedText(c.lastComponent, grouped);
			if (isPartial) return cachedText(c.lastComponent, withResultLead(theme, theme.fg("dim", TOOL_PROGRESS_LIST)));
			if (c.isError) {
				return cachedText(
					c.lastComponent,
					withResultLead(theme, theme.fg("error", resultText(result) || TOOL_ERR_LIST)),
				);
			}
			// The `[N entries limit reached…]` trailer is not a directory entry.
			const raw = stripNoticesTrailer(resultText(result));
			if (!raw || isEmptySentinel(raw)) {
				return cachedText(c.lastComponent, withResultLead(theme, theme.fg("muted", TOOL_EMPTY_LS)));
			}
			const items = raw.split("\n").filter((l) => l.trim().length > 0);
			const stat = toolStatEntries(theme.bold(String(items.length)));
			if (!expanded) return cachedText(c.lastComponent, withResultLead(theme, stat));
			return expandedStatBody(c, theme, `ls\u0000${stat}`, stat, items);
		},
	});

	// --- edit / write: diff rendering ---------------------------------------

	/**
	 * Snapshot the old file content before execution so renderResult can diff even
	 * if renderCall never ran (resume, compaction).
	 *
	 * Lifetime: filled in execute and read across re-renders. Expand toggles re-run
	 * renderCall/renderResult AFTER tool_execution_end, so this must NOT be cleared
	 * there — otherwise an existing file flips to "Create" + whole-file-added on
	 * the next render. Cleared per session and bounded to MAX_WRITE_SNAPSHOTS
	 * (FIFO); toolCallIds are unique per session, so no cross-session staleness.
	 */
	const writeOldContent = new Map<string, string>();
	const writeExistedBefore = new Map<string, boolean>();
	// toolCallIds whose old file exceeded MAX_DIFF_FILE_BYTES: skip the diff and
	// render "Wrote N lines" instead of reading the whole file into memory.
	const writeOversize = new Set<string>();
	/** Insert into a snapshot map, evicting the oldest key past the cap. */
	const boundSnapshots = (): void => {
		while (writeOldContent.size > MAX_WRITE_SNAPSHOTS) {
			const oldest = writeOldContent.keys().next().value;
			if (oldest === undefined) break;
			writeOldContent.delete(oldest);
			writeExistedBefore.delete(oldest);
			writeOversize.delete(oldest);
		}
	};
	pi.on("session_start", async () => {
		writeOldContent.clear();
		writeExistedBefore.clear();
		writeOversize.clear();
	});

	const writeTool = createWriteToolDefinition(cwd);
	pi.registerTool({
		name: "write",
		label: "write",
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
			if (grouped !== undefined) return cachedText(c.lastComponent, grouped);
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
			if (isPartial) return cachedText(c.lastComponent, withResultLead(theme, theme.fg("dim", TOOL_PROGRESS_WRITE)));

			// Three states: true = overwrite (diff), false = new file (preview),
			// undefined = snapshot lost (resume/compaction) — degrade to the stat line
			// instead of mis-rendering history as a new file.
			const existedEntry = writeExistedBefore.get(c.toolCallId);
			const existed = existedEntry === true;
			const old = existed ? (writeOldContent.get(c.toolCallId) ?? "") : "";

			if (c.isError) {
				return cachedText(
					c.lastComponent,
					withResultLead(theme, theme.fg("error", resultText(result) || TOOL_ERR_GENERIC)),
				);
			}

			const wargs = c.args as { path?: string; content?: string } | undefined;
			const fp = String(wargs?.path ?? "");
			const content = String(wargs?.content ?? "");

			if (existedEntry === undefined) {
				const lineCount = countLines(content);
				const head = toolStatWrote(theme.bold(String(lineCount)), theme.bold(shortPath(c.cwd, fp)));
				return cachedText(c.lastComponent, withResultLead(theme, head));
			}

			// The old file was too big to snapshot; skip the diff and report the line
			// count, matching CC's "Wrote N lines to <path>".
			if (writeOversize.has(c.toolCallId)) {
				const lineCount = countLines(content);
				const head = toolStatWrote(theme.bold(String(lineCount)), theme.bold(shortPath(c.cwd, fp)));
				return cachedText(c.lastComponent, withResultLead(theme, head));
			}

			const palette = getPalette(theme);
			setDiffPalette(palette);
			const diff = parseDiff(old, content);
			const lang = diffLanguage(fp);
			const stat = renderDiffStatLine(diff.added, diff.removed);
			const key = `write:${c.toolCallId}:${old.length}:${content.length}:${expanded ? 1 : 0}`;

			// New file: CC FileWriteTool — `Wrote N lines to <path>`, first 10 lines
			// highlighted, `… +N lines`, ctrl+o hint.
			if (!existed && !expanded) {
				const lineCount = countLines(content);
				const shown = (content.endsWith("\n") ? content.slice(0, -1) : content)
					.split("\n")
					.slice(0, WRITE_PREVIEW_LINES);
				const plusLines = lineCount - WRITE_PREVIEW_LINES;
				const hl = shikiHighlighter(shikiThemeForPalette(palette));
				let body = hl(shown.join("\n"), lang)?.join("\n") ?? shown.map((l) => theme.fg("dim", l || " ")).join("\n");
				if (plusLines > 0) {
					body += `\n${theme.fg("muted", moreLines(plusLines))}`;
				}
				body += `\n${italic(theme.fg("dim", HINT_CTRL_O_EXPAND))}`;
				const head = toolStatWrote(theme.bold(String(lineCount)), theme.bold(shortPath(c.cwd, fp)));
				// Warm shiki asynchronously and re-render with highlight when ready.
				// Attach .then(invalidate) only once per key: c.invalidate() re-runs
				// renderResult, which would attach another .then and form a microtask
				// self-loop that freezes the TUI. `key` alone is not enough because pi
				// re-runs renderResult on the same key every frame, so track it in state.
				if (c.state._wwkDone !== key) {
					c.state._wwkDone = key;
					void warmHighlightCache(shown.join("\n"), lang, shikiThemeForPalette(palette)).then(() => {
						if (c.state._wwkDone !== key) return;
						c.invalidate();
					});
				}
				return cachedText(c.lastComponent, leadBody(theme, `${head}\n${body}`));
			}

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
			const fp = String(args?.path ?? "");
			// CC's edit header verb is Update (FileEditTool userFacingName), never
			// "Edit". Just the path, no edits-count suffix.
			const summary = shortPath(c.cwd, fp);
			return makeText(c.lastComponent, toolHeader(TOOL_LABEL_UPDATE, summary, theme, statusDot(c, theme)));
		},
		renderResult(result, { expanded, isPartial }, theme, ctx) {
			const c = ctx as unknown as RenderContext;
			if (isPartial) return cachedText(c.lastComponent, withResultLead(theme, theme.fg("dim", TOOL_PROGRESS_EDIT)));
			if (c.isError) {
				return cachedText(
					c.lastComponent,
					withResultLead(theme, theme.fg("error", resultText(result) || TOOL_ERR_GENERIC)),
				);
			}

			const eargs = c.args as { path?: string; edits?: Array<{ oldText: string; newText: string }> } | undefined;
			const fp = String(eargs?.path ?? "");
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
