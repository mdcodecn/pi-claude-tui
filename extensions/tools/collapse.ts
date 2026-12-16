/**
 * Read/search collapse: classification and summary wording, ported from
 * dsh-tui's collapse.ts. The pure functions (shell classification, MCP query
 * detection, collapsedSummary) are verbatim; the node-list group builder is
 * replaced by the event-driven tracker in grouping.ts.
 */
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import {
	COLLAPSE_JOINER,
	collapseBashRan,
	collapseBashRunning,
	collapseCodemode,
	collapseEdit,
	collapseFailed,
	collapseList,
	collapseMcpQueried,
	collapseMcpQueriedTimes,
	collapseMcpQuerying,
	collapseMcpQueryingTimes,
	collapseRead,
	collapseSearch,
	collapseThinking,
	collapseWrite,
	TOOL_LABEL_MCP,
	UNIT_HOUR,
	UNIT_MINUTE,
	UNIT_SECOND,
} from "../messages.js";

// Shell words that make a command a search.
const BASH_SEARCH_COMMANDS = new Set(["find", "grep", "rg", "ag", "ack", "locate", "which", "whereis"]);
// Shell words that make a command a read.
const BASH_READ_COMMANDS = new Set([
	"cat",
	"head",
	"tail",
	"less",
	"more",
	"wc",
	"stat",
	"file",
	"strings",
	"jq",
	"awk",
	"cut",
	"sort",
	"uniq",
	"tr",
]);
// Shell words that list a directory.
const BASH_LIST_COMMANDS = new Set(["ls", "tree", "du"]);
// Semantically neutral words.
const BASH_NEUTRAL_COMMANDS = new Set(["echo", "printf", "true", "false", ":"]);

const REDIRECT_OPERATORS = new Set([">", ">>", ">&", "2>", "2>>", "2>&", "<"]);
const WRITE_REDIRECT_OPERATORS = new Set([">", ">>", ">&", "2>", "2>>", "2>&"]);
const FD_DUP_OPERATORS = new Set([">&", "2>&"]);
const NULL_DEVICE = "/dev/null";
const FIND_MUTATING_FLAGS = new Set(["-delete", "-exec", "-execdir", "-ok", "-okdir", "-fprint", "-fprintf"]);
const COMMAND_SUBSTITUTION = /\$\(|`|<\(/u;
const SEPARATOR_OPERATORS = new Set(["|", "||", "&&", ";", "&"]);

const MCP_PREFIX = "mcp__";
const MCP_READ_VERBS = new Set([
	"search",
	"find",
	"get",
	"list",
	"read",
	"fetch",
	"query",
	"describe",
	"view",
	"lookup",
	"browse",
	"inspect",
	"show",
]);
const MCP_WRITE_VERBS = new Set([
	"create",
	"update",
	"delete",
	"remove",
	"write",
	"set",
	"add",
	"send",
	"post",
	"patch",
	"save",
	"clear",
	"drop",
	"move",
	"rename",
	"upload",
	"insert",
	"edit",
	"append",
	"archive",
	"close",
	"cancel",
	"run",
	"execute",
]);

export type CollapseKind = "search" | "read" | "list" | "mcp" | "bash" | "edit" | "write" | "codemode";

export interface CollapseClassification {
	kind: CollapseKind;
	server?: string;
	path?: string;
	hint?: CollapseHint;
}

export interface CollapseHint {
	// "comment" = a bash call's leading `# comment` label (CC BashTool shows the
	// human label, not the raw command); rendered without the `$ ` prefix.
	kind: "path" | "pattern" | "command" | "comment" | "thinking";
	value: string;
}

// `sort -o` / `uniq <in> <out>` write files through their arguments.
function writesThroughArguments(base: string, words: readonly string[]): boolean {
	const args = words.slice(1);
	if (base === "sort") {
		return args.some((word) => word.startsWith("--output") || /^-[a-zA-Z]*o$/u.test(word));
	}
	if (base === "uniq") {
		const valued = new Set(["-f", "-s", "-w", "--skip-fields", "--skip-chars", "--check-chars"]);
		let operands = 0;
		for (let index = 0; index < args.length; index += 1) {
			const word = args[index] as string;
			if (valued.has(word)) {
				index += 1;
				continue;
			}
			if (word.startsWith("-") && word !== "-") continue;
			operands += 1;
		}
		return operands >= 2;
	}
	return false;
}

// Split on shell operators, honoring quotes and escapes. Returns undefined on an
// unterminated quote so the caller bails instead of guessing.
function splitCommandWithOperators(command: string): string[] | undefined {
	const parts: string[] = [];
	let current = "";
	let quote: string | undefined;
	let index = 0;
	const flush = (): void => {
		const trimmed = current.trim();
		if (trimmed !== "") parts.push(trimmed);
		current = "";
	};
	while (index < command.length) {
		const char = command[index] as string;
		if (quote !== undefined) {
			current += char;
			if (char === quote) quote = undefined;
			index += 1;
			continue;
		}
		if (char === '"' || char === "'") {
			quote = char;
			current += char;
			index += 1;
			continue;
		}
		if (char === "\\" && index + 1 < command.length) {
			current += char + (command[index + 1] as string);
			index += 2;
			continue;
		}
		const triple = command.slice(index, index + 3);
		if (triple === "2>>" || triple === "2>&") {
			flush();
			parts.push(triple);
			index += 3;
			continue;
		}
		const pair = command.slice(index, index + 2);
		if (pair === "||" || pair === "&&" || pair === ">>" || pair === ">&" || pair === "2>") {
			flush();
			parts.push(pair);
			index += 2;
			continue;
		}
		if (char === "|" || char === ";" || char === "&" || char === ">" || char === "<" || char === "\n") {
			flush();
			parts.push(char);
			index += 1;
			continue;
		}
		current += char;
		index += 1;
	}
	if (quote !== undefined) return undefined;
	flush();
	return parts;
}

// Classify a shell command as read-only search/read/list; any other verb bails.
export function classifyShellCommand(command: string): {
	isSearch: boolean;
	isRead: boolean;
	isList: boolean;
} {
	const none = { isSearch: false, isRead: false, isList: false };
	if (COMMAND_SUBSTITUTION.test(command)) return none;
	const parts = splitCommandWithOperators(command);
	if (parts === undefined || parts.length === 0) return none;
	let hasSearch = false;
	let hasRead = false;
	let hasList = false;
	let hasCommand = false;
	let redirect: string | undefined;
	for (const part of parts) {
		if (redirect !== undefined) {
			const operator = redirect;
			redirect = undefined;
			if (!WRITE_REDIRECT_OPERATORS.has(operator)) continue;
			const target = part.split(/\s+/)[0] ?? "";
			if (FD_DUP_OPERATORS.has(operator) && /^\d+-?$/u.test(target)) continue;
			if (target === NULL_DEVICE) continue;
			return none;
		}
		if (REDIRECT_OPERATORS.has(part)) {
			redirect = part;
			continue;
		}
		if (SEPARATOR_OPERATORS.has(part)) continue;
		const words = part.split(/\s+/);
		const base = words[0];
		if (base === undefined || base === "") continue;
		if (BASH_NEUTRAL_COMMANDS.has(base)) continue;
		hasCommand = true;
		const isSearch = BASH_SEARCH_COMMANDS.has(base);
		const isRead = BASH_READ_COMMANDS.has(base);
		const isList = BASH_LIST_COMMANDS.has(base);
		if (!isSearch && !isRead && !isList) return none;
		if (base === "find" && words.some((word) => FIND_MUTATING_FLAGS.has(word))) return none;
		if (writesThroughArguments(base, words)) return none;
		if (isSearch) hasSearch = true;
		if (isRead) hasRead = true;
		if (isList) hasList = true;
	}
	if (redirect !== undefined && WRITE_REDIRECT_OPERATORS.has(redirect)) return none;
	if (!hasCommand) return none;
	return { isSearch: hasSearch, isRead: hasRead, isList: hasList };
}

function argString(args: unknown, key: string): string | undefined {
	if (typeof args !== "object" || args === null) return undefined;
	const value = (args as Record<string, unknown>)[key];
	return typeof value === "string" && value !== "" ? value : undefined;
}

function mcpParts(name: string): { server: string; raw: string } | undefined {
	if (!name.startsWith(MCP_PREFIX)) return undefined;
	const rest = name.slice(MCP_PREFIX.length);
	const separator = rest.indexOf("__");
	if (separator <= 0) return undefined;
	return { server: rest.slice(0, separator), raw: rest.slice(separator + 2) };
}

function isMcpQuery(raw: string): boolean {
	const verb = raw
		.replace(/([a-z\d])([A-Z])/g, "$1_$2")
		.replace(/-/g, "_")
		.toLowerCase()
		.split("_")
		.filter((part) => part !== "");
	if (verb[0] !== undefined && MCP_WRITE_VERBS.has(verb[0])) return false;
	return verb.slice(0, 2).some((part) => MCP_READ_VERBS.has(part));
}

function compactCommand(command: string): string {
	return command
		.split("\n")
		.map((line) => line.replace(/\s+/g, " ").trim())
		.filter((line) => line !== "")
		.join("\n");
}

/**
 * CC BashTool label: the first leading `# comment` line (hash stripped) is the
 * human label for the call, so the collapsed hint shows it instead of the raw
 * command. Blank lines are skipped.
 */
function leadingComment(command: string): string | undefined {
	for (const line of command.split("\n")) {
		const trimmed = line.trim();
		if (trimmed === "") continue;
		if (!trimmed.startsWith("#")) return undefined;
		const text = trimmed.slice(1).trim();
		return text !== "" ? text : undefined;
	}
	return undefined;
}

/**
 * Drop leading blank and `# comment` lines so the shell classifier sees the real
 * command — a `#` first word makes classifyShellCommand bail.
 */
function stripLeadingComments(command: string): string {
	const lines = command.split("\n");
	let i = 0;
	for (; i < lines.length; i++) {
		const trimmed = (lines[i] ?? "").trim();
		if (trimmed === "" || trimmed.startsWith("#")) continue;
		break;
	}
	return lines.slice(i).join("\n");
}

/** 脚本摘要占多少显示列（与 builtins.summarizeText 的默认口径一致）。 */
const SCRIPT_SUMMARY_COLUMNS = 60;

/** 摘要用的单行截断：压掉换行，超宽按终端列截。 */
function summarizeLine(text: string): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return visibleWidth(flat) > SCRIPT_SUMMARY_COLUMNS ? truncateToWidth(flat, SCRIPT_SUMMARY_COLUMNS, "…") : flat;
}

/**
 * codemode 脚本的折叠摘要：首条注释当标签（去掉 `//`），没有注释就取第一行非空代码；
 * `// @options:` 是脚本选项，不是意图说明，跳过。都找不到时返回空串。
 */
export function codemodeSummary(code: string): string {
	for (const line of code.split("\n")) {
		const trimmed = line.trim();
		if (trimmed === "" || trimmed.startsWith("// @options:")) continue;
		if (trimmed.startsWith("//")) {
			const comment = trimmed.slice(2).trim();
			if (comment === "") continue;
			return summarizeLine(comment);
		}
		return summarizeLine(trimmed);
	}
	return "";
}

/**
 * Classify one tool call for group membership: pi's builtin tools
 * (read/bash/grep/find/ls/edit/write) plus `mcp__*` and codemode scripts.
 * Every bash call classifies — a non-read-only one joins the group as a counted command.
 */
export function classifyToolCall(name: string, args: unknown): CollapseClassification | undefined {
	const mcp = mcpParts(name);
	if (mcp !== undefined) {
		if (!isMcpQuery(mcp.raw)) return undefined;
		const query = argString(args, "query") ?? argString(args, "pattern");
		return {
			kind: "mcp",
			server: mcp.server,
			...(query === undefined ? {} : { hint: { kind: "pattern", value: query } as const }),
		};
	}
	switch (name) {
		case "read": {
			const path = argString(args, "path") ?? argString(args, "file_path");
			return {
				kind: "read",
				...(path === undefined ? {} : { path, hint: { kind: "path", value: path } as const }),
			};
		}
		case "grep":
		case "find": {
			const pattern = argString(args, "pattern");
			return {
				kind: "search",
				...(pattern === undefined ? {} : { hint: { kind: "pattern", value: pattern } as const }),
			};
		}
		case "ls": {
			return { kind: "list" };
		}
		case "edit":
		case "write": {
			const path = argString(args, "path") ?? argString(args, "file_path");
			return {
				kind: name === "write" ? "write" : "edit",
				...(path === undefined ? {} : { path, hint: { kind: "path", value: path } as const }),
			};
		}
		case "codemode": {
			const summary = codemodeSummary(argString(args, "code") ?? "");
			return { kind: "codemode", ...(summary === "" ? {} : { hint: { kind: "comment", value: summary } as const }) };
		}
		case "bash": {
			const command = argString(args, "command");
			if (command === undefined) return undefined;
			const comment = leadingComment(command);
			// Classify the command without its leading comment lines — a `#` first
			// word makes classifyShellCommand bail (not a known verb).
			const stripped = stripLeadingComments(command);
			const { isSearch, isRead, isList } = classifyShellCommand(stripped);
			// 只读动词仍按「搜索/列出/读取」计数（CC 用分类路由只读 bash）；其余命令是
			// 真正跑活的一次执行，计入组的 bashCount。
			let kind: CollapseKind = "bash";
			if (isSearch) kind = "search";
			else if (isList && !isRead) kind = "list";
			else if (isRead) kind = "read";
			return {
				kind,
				hint:
					comment !== undefined
						? { kind: "comment", value: comment }
						: { kind: "command", value: compactCommand(stripped) },
			};
		}
		default:
			return undefined;
	}
}

// Ported from dsh-tui's CollapsedGroup (trimmed to what the renderer needs).
export interface CollapsedGroup {
	searchCount: number;
	readCount: number;
	listCount: number;
	/** 组内编辑 / 写入过的文件数（按路径去重，与读文件同一口径）。 */
	editCount: number;
	writeCount: number;
	codemodeCount: number;
	bashCount: number;
	mcpCallCount: number;
	mcpServers: readonly string[];
	thinkingMs: number;
	running: boolean;
	active: boolean;
	/** 组内已失败的成员数，摘要末尾的失败提示读它。 */
	failedCount: number;
}

// dsh-tui COLLAPSE_THINKING_MIN_MS.
export const COLLAPSE_THINKING_MIN_MS = 1_000;

// dsh-tui i18n/messages.ts collapse.* strings：中文表在 ../messages.js。
// 原先这里的 plural(count, one, other) 随英文单复数一起去掉了，中文量词固定。

// The thinking duration is a settled accumulator, attributed when the thinking
// span closes (before the group's tools start). CC v2.1.234 folds it into the
// collapsed group line: present tense "thinking for Xs" while the group is
// active, past "thought for Xs" once settled.
export function groupThinkingMs(group: CollapsedGroup): number {
	return Math.max(0, group.thinkingMs);
}

/** 毫秒 → `45秒` / `1分23秒` / `2小时5分1秒`；要不要报由调用方的门槛决定。 */
export function formatDuration(ms: number): string {
	const elapsed = Math.max(0, ms);
	if (elapsed < 60_000) return `${Math.floor(elapsed / 1000)}${UNIT_SECOND}`;
	let seconds = Math.round((elapsed % 60_000) / 1000);
	let minutes = Math.floor((elapsed % 3_600_000) / 60_000);
	let hours = Math.floor(elapsed / 3_600_000);
	if (seconds === 60) {
		seconds = 0;
		minutes += 1;
	}
	if (minutes === 60) {
		minutes = 0;
		hours += 1;
	}
	return hours > 0
		? `${hours}${UNIT_HOUR}${minutes}${UNIT_MINUTE}${seconds}${UNIT_SECOND}`
		: `${minutes}${UNIT_MINUTE}${seconds}${UNIT_SECOND}`;
}

/**
 * dsh-tui collapsedSummary: present tense while the group runs, past tense once
 * it settles; each fragment agrees with its own count. The tense is driven by
 * `group.active`, not a wall clock. `styleCount` styles the count numbers
 * (CC wraps every count in <Bold>); the thinking duration is a clock, not a
 * count, so it is never styled. `styleFailed` colors the failure suffix, which
 * the settled line's dim wrap would otherwise swallow.
 */
export function collapsedSummary(
	group: CollapsedGroup,
	styleCount?: (count: number) => string,
	styleFailed?: (text: string) => string,
): string {
	const n = (count: number): string => (styleCount ? styleCount(count) : String(count));
	const parts: string[] = [];
	// 时态跟随组的 ACTIVE 窗口（整轮生成落定前都是进行式，跨批次间的思考暂停），
	// 不是单个工具是否刚结束——一个工具跑完不会立刻把整行翻成过去式。
	const active = group.active;
	const fragment = (kind: "search" | "read" | "list" | "edit" | "write" | "codemode", count: number): void => {
		parts.push(
			kind === "search"
				? collapseSearch(n(count), active)
				: kind === "read"
					? collapseRead(n(count), active)
					: kind === "list"
						? collapseList(n(count), active)
						: kind === "edit"
							? collapseEdit(n(count), active)
							: kind === "write"
								? collapseWrite(n(count), active)
								: collapseCodemode(n(count), active),
		);
	};
	// CC folds the thinking duration into the collapsed group line, same
	// active/settled tense as the search/read fragments.
	const thinking = groupThinkingMs(group);
	if (thinking >= COLLAPSE_THINKING_MIN_MS) {
		parts.push(collapseThinking(formatDuration(thinking), active));
	}
	if (group.searchCount > 0) fragment("search", group.searchCount);
	if (group.readCount > 0) fragment("read", group.readCount);
	if (group.listCount > 0) fragment("list", group.listCount);
	if (group.editCount > 0) fragment("edit", group.editCount);
	if (group.writeCount > 0) fragment("write", group.writeCount);
	if (group.codemodeCount > 0) fragment("codemode", group.codemodeCount);
	if (group.mcpCallCount > 0) {
		const server = group.mcpServers.length > 0 ? group.mcpServers.join(", ") : TOOL_LABEL_MCP;
		// 单次查询不报次数，多次才带「N 次」，与英文表同形。
		parts.push(
			group.mcpCallCount === 1
				? active
					? collapseMcpQuerying(server)
					: collapseMcpQueried(server)
				: active
					? collapseMcpQueryingTimes(server, n(group.mcpCallCount))
					: collapseMcpQueriedTimes(server, n(group.mcpCallCount)),
		);
	}
	// CC counts bash last (and gates it on fullscreen); pi has no fullscreen, so
	// every grouped bash call counts.
	if (group.bashCount > 0) {
		parts.push(active ? collapseBashRunning(n(group.bashCount)) : collapseBashRan(n(group.bashCount)));
	}
	// 失败片段不是动词短语，接在整句末尾而不是当成一个片段参与连接。
	let text = parts.join(COLLAPSE_JOINER);
	if (group.failedCount > 0) {
		const failure = collapseFailed(n(group.failedCount));
		text += styleFailed ? styleFailed(failure) : failure;
	}
	// 中文没有首字母大写形态，原先的 capped 处理随之去掉。
	return group.active ? `${text}…` : text;
}

/** dsh-tui formatCollapseHint: cap the hint at 300 chars. */
export function formatCollapseHint(hint: CollapseHint, displayPath: (path: string) => string): string {
	const text =
		hint.kind === "path"
			? displayPath(hint.value)
			: hint.kind === "thinking"
				? hint.value
				: hint.kind === "pattern"
					? `"${hint.value}"`
					: hint.kind === "comment"
						? hint.value
						: `$ ${hint.value}`;
	return text.length > 300 ? `${text.slice(0, 299)}…` : text;
}
