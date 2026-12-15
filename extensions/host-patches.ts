/**
 * Runtime patches on host classes. Remove once pi ships the same fixes.
 *
 * `AssistantMessageComponent`, `CustomMessageComponent`, `UserMessageComponent`
 * and `InteractiveMode` are public exports of @earendil-works/pi-coding-agent,
 * and pi's loader aliases that specifier to the host's running module — so
 * wrapping prototype methods here patches the live classes the host renders
 * with. No host files are modified.
 *
 * 1. AssistantMessageComponent.render — drop stray blank rows.
 *    updateContent predicts spacing from raw message data, so a thinking block
 *    that renders zero rows (our collapsed transformer) still earns a top
 *    Spacer; thinking+toolCall messages can leave several blank rows in a row.
 *    An all-blank render becomes []; a run of leading blanks collapses to one
 *    (the first row may carry the OSC133 copy-zone mark).
 *
 * 2. InteractiveMode.showStatus — drop the exact "Tool output: expanded |
 *    collapsed" notice. showStatus appends a permanent row to the transcript,
 *    while CC's ctrl+o leaves no trace: the expansion is the feedback.
 *
 * 3. CustomMessageComponent.render — drop a block that renders only blanks.
 *    构造函数先 addChild(new Spacer(1))，扩展渲染器交回 0 行时（诊断已并进编辑
 *    行尾）就只剩这个空行。
 *
 * 4. UserMessageComponent.render — 用户消息只占一行。
 *    多行输入（粘贴的代码、编辑器里换的行）会把消息撑成一大块；这里把原文压平
 *    （去掉独占一行的代码围栏，换行折成空格）后按可用宽度截断加省略号，然后自绘
 *    一行纯文本：前景/背景直接复用内部 Markdown 的样式函数，背景仍是铺满整行的
 *    userMessageBg。
 *
 * All wrappers delegate to the original and are Symbol-flag guarded, so they
 * stay idempotent across reloads and multiple extension instances.
 */
import {
	AssistantMessageComponent,
	CustomMessageComponent,
	InteractiveMode,
	UserMessageComponent,
} from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";

// CSI + OSC (BEL or ST terminated) + charset selects. OSC matters because the
// host wraps a message's first/last row in OSC133 zone marks, which the
// all-blank check must see through.
const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][AB0]/g;

function isBlankRow(line: unknown): boolean {
	return typeof line === "string" && line.replace(ANSI_RE, "").trim() === "";
}

const BLANK_RENDER_FLAG = Symbol.for("pi-claude-tui:assistant-blank-render");
const CUSTOM_BLANK_RENDER_FLAG = Symbol.for("pi-claude-tui:custom-blank-render");
const STATUS_FLAG = Symbol.for("pi-claude-tui:tool-output-status");
const USER_ROW_FLAG = Symbol.for("pi-claude-tui:user-single-row");

// 复制区标记：宿主把消息首行标成 zone start、末行标成 zone end + prompt start。
const OSC_ZONE_START = "\x1b]133;A\x07";
const OSC_ZONE_END_MARK = "\x1b]133;B\x07\x1b]133;C\x07";

/** 按字素截断：宽字符和 emoji 不会被切掉半个。 */
const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** 用户原文压成一行：独占一行的代码围栏丢弃，换行与连续空白折成一个空格。 */
function flattenUserMessage(text: string): string {
	const body = text
		.split(/\r?\n/)
		.filter((line) => !/^\s*(?:```|~~~)/.test(line))
		.join(" ");
	return body.replace(/\s+/g, " ").trim();
}

/**
 * 按可见宽度截到一行，超出用省略号收尾。
 *
 * 不用 truncateToWidth：它会在省略号前后插 SGR reset，中断宿主铺的 userMessageBg。
 * 用户原文里的转义序列在这里没有意义，先剥掉再按 grapheme 计宽截断。
 */
function clipUserRow(text: string, maxWidth: number): string {
	const clean = text.includes("\x1b") ? stripTerminalSequences(text) : text;
	if (visibleWidth(clean) <= maxWidth) return clean;
	const budget = maxWidth - visibleWidth("…");
	let out = "";
	let used = 0;
	for (const { segment } of graphemeSegmenter.segment(clean)) {
		const width = visibleWidth(segment);
		if (used + width > budget) break;
		out += segment;
		used += width;
	}
	return `${out}…`;
}

/** 内部 Markdown 子组件：defaultTextStyle 在宿主里是 private，运行时是普通字段。 */
interface HostMarkdownChild {
	defaultTextStyle?: {
		color?: (text: string) => string;
		bgColor?: (text: string) => string;
	};
}

/** UserMessageComponent 的 text/outputPad 在宿主里是 private，运行时为普通字段。 */
interface HostUserMessage {
	text?: unknown;
	outputPad?: unknown;
	children?: HostMarkdownChild[];
}

/** The host notice dropped by patch 2 (interactive-mode.js setToolsExpanded). */
const TOOL_OUTPUT_STATUS_RE = /^Tool output: (?:expanded|collapsed)$/;

/**
 * The prototype surface the patches touch. They reach past the classes' own
 * types (one member is `private` in the host), so they go through this narrow
 * structural view instead of `any`; the symbol index carries the idempotence
 * flags.
 */
interface HostPrototype {
	render?: (this: unknown, width: number) => string[];
	showStatus?: (this: unknown, message: unknown) => unknown;
	[key: symbol]: unknown;
}

export function installHostPatches(): void {
	const amProto = AssistantMessageComponent.prototype as unknown as HostPrototype;
	if (!amProto[BLANK_RENDER_FLAG] && typeof amProto.render === "function") {
		const originalRender = amProto.render;
		amProto.render = function ccUiBlankMessageRender(this: unknown, width: number): string[] {
			const lines = originalRender.call(this, width);
			if (!Array.isArray(lines) || lines.length === 0) return lines;
			let blank = 0;
			while (blank < lines.length && isBlankRow(lines[blank])) blank++;
			if (blank === lines.length) return [];
			// Collapse leading blanks but keep lines[0] — it may carry the OSC133
			// zone-start mark.
			if (blank > 1) lines.splice(1, blank - 1);
			return lines;
		};
		amProto[BLANK_RENDER_FLAG] = true;
	}

	// 自定义消息块（pi-lsp 诊断通知走这条）折叠后只剩构造函数里的 Spacer，
	// 全空就不占行。
	const cmProto = CustomMessageComponent.prototype as unknown as HostPrototype;
	if (!cmProto[CUSTOM_BLANK_RENDER_FLAG] && typeof cmProto.render === "function") {
		const originalRender = cmProto.render;
		cmProto.render = function ccUiBlankCustomMessageRender(this: unknown, width: number): string[] {
			const lines = originalRender.call(this, width);
			if (!Array.isArray(lines) || lines.length === 0) return lines;
			return lines.every(isBlankRow) ? [] : lines;
		};
		cmProto[CUSTOM_BLANK_RENDER_FLAG] = true;
	}

	const imProto = InteractiveMode.prototype as unknown as HostPrototype;
	if (!imProto[STATUS_FLAG] && typeof imProto.showStatus === "function") {
		const originalShowStatus = imProto.showStatus;
		imProto.showStatus = function ccUiFilteredShowStatus(this: unknown, message: unknown): unknown {
			if (typeof message === "string" && TOOL_OUTPUT_STATUS_RE.test(message)) return undefined;
			return originalShowStatus.call(this, message);
		};
		imProto[STATUS_FLAG] = true;
	}

	const umProto = UserMessageComponent.prototype as unknown as HostPrototype & HostUserMessage;
	if (!umProto[USER_ROW_FLAG] && typeof umProto.render === "function") {
		umProto.render = function ccUiSingleRowUserMessage(this: unknown, width: number): string[] {
			const self = this as HostUserMessage;
			// 内部 Markdown 只拿来取配色：不能跑它的渲染，否则内联语法（链接会展开成
			// URL + OSC8）会把已经按宽度截好的单行重新撑破。
			const style = self.children?.[0]?.defaultTextStyle;
			const pad = typeof self.outputPad === "number" ? self.outputPad : 1;
			const availWidth = Math.max(1, width - pad * 2);
			const raw = typeof self.text === "string" ? self.text : "";
			const row = clipUserRow(flattenUserMessage(raw), availWidth);
			const gutter = " ".repeat(pad);
			const body = style?.color ? style.color(row) : row;
			const line = gutter + body + gutter;
			// 左留白 + 内容 + 右留白补齐到整行宽后再上背景，色块才能铺满整行。
			const padded = line + " ".repeat(Math.max(0, width - visibleWidth(line)));
			const painted = style?.bgColor ? style.bgColor(padded) : padded;
			return [OSC_ZONE_START + OSC_ZONE_END_MARK + painted];
		};
		umProto[USER_ROW_FLAG] = true;
	}
}
