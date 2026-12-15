/**
 * ask_user_question 工具的一行折叠（rpiv-ask-user-question 的问卷接口）。
 *
 * 该工具由 @juicesharp/rpiv-ask-user-question 注册，同名 registerTool 抢不到它（宿主收集
 * 工具时先注册者赢），所以走 registerToolRenderer 只换渲染、不碰 execute，做法与 lsp.ts、
 * subagent.ts 一致。折叠态整条调用占一行 `⏺ 提问(用哪个方案？)  选择：方案 A`，多题时
 * 括号里给题头串、尾巴给每题答案；ctrl+o 展开按题列问题、答案与备注，不再列选项。
 *
 * 入参是 questions 数组（1-4 题，每题带 options），结果 details 是 answers 数组：
 * 每题一条，kind 区分选项 / 自定义 / 多选，多选的选择在 selected，备注在 notes；取消与
 * 校验失败看 cancelled 与 error。等待用户作答期间没有结果，折叠态只有调用头一行（状态点
 * 闪烁），结果到达后由结果槽认领这一行。
 */

import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { TOOL_ERR_GENERIC, TOOL_LABEL_QUESTION } from "../messages.js";
import {
	collapsedRow,
	expandedStatBody,
	type RenderContext,
	resultOwnsRow,
	resultText,
	statusDot,
	summarizeText,
	toolHeader,
	withResultLead,
} from "./builtins.js";
import { makeText } from "./grouping.js";

/** 宿主给 ask_user_question 的单道题。 */
interface QuestionItem {
	question?: string;
	header?: string;
}

/** 宿主给 ask_user_question 的入参：题目列表。 */
interface QuestionParams {
	questions?: unknown;
}

/** details 里的单题答案：kind 区分选项 / 自定义 / 多选。 */
interface QuestionAnswer {
	questionIndex?: number;
	question?: string;
	kind?: string;
	answer?: string | null;
	selected?: unknown;
	notes?: string;
}

/** 工具结果 details：每题一条答案，外加取消、未答与整体备注。 */
interface QuestionDetails {
	answers?: unknown;
	cancelled?: boolean;
	globalNote?: string;
	unanswered?: unknown;
	error?: string;
}

/** 答案摘要最多占多少显示列。 */
const ANSWER_COLUMNS = 60;

function readParams(args: unknown): QuestionParams {
	return (typeof args === "object" && args !== null ? args : {}) as QuestionParams;
}

function readDetails(details: unknown): QuestionDetails {
	return (typeof details === "object" && details !== null ? details : {}) as QuestionDetails;
}

/** 跨扩展读到的字段类型不保证，字符串以外一律当没有。 */
function textOf(value: unknown): string {
	return typeof value === "string" ? value : "";
}

/** 把二次编码的 JSON 串解回结构（rpiv #244 的回放形态）；解不开就当没有。 */
function decodeJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

/**
 * 题目列表：回放的历史记录里 questions 及其元素可能是二次编码的 JSON 串（rpiv #244），
 * 这里也解一次，其余形状按空对象/空列表处理，渲染路径不能抛。
 */
function readQuestions(args: unknown): QuestionItem[] {
	const raw = readParams(args).questions;
	const list = typeof raw === "string" ? decodeJson(raw) : raw;
	if (!Array.isArray(list)) return [];
	return list.map((item) => {
		const value = typeof item === "string" ? decodeJson(item) : item;
		return typeof value === "object" && value !== null ? (value as QuestionItem) : {};
	});
}

function readAnswers(details: QuestionDetails): QuestionAnswer[] {
	const raw = details.answers;
	if (!Array.isArray(raw)) return [];
	return raw.map((item) => (typeof item === "object" && item !== null ? (item as QuestionAnswer) : {}));
}

function readUnanswered(details: QuestionDetails): number[] {
	const raw = details.unanswered;
	if (!Array.isArray(raw)) return [];
	return raw.filter((item): item is number => typeof item === "number");
}

/** 括号里的摘要：单题给题干（没题干退回题头），多题给题头串，没有题头报题数。 */
function questionSummary(args: unknown): string {
	const questions = readQuestions(args);
	if (questions.length === 0) return "";
	if (questions.length === 1) {
		const q = questions[0];
		return summarizeText(textOf(q.question) || textOf(q.header), 60);
	}
	const headers = questions.map((q) => (typeof q.header === "string" ? q.header.trim() : "")).filter((h) => h !== "");
	return headers.length > 0 ? summarizeText(headers.join(" · "), 60) : `${questions.length} 个问题`;
}

/** 单题答案的文本：选项 / 自定义 / 多选（多选还会带上自定义那一行）。 */
function answerLabel(answer: QuestionAnswer): string {
	if (answer.kind === "multi") {
		const selected = Array.isArray(answer.selected)
			? answer.selected.filter((v): v is string => typeof v === "string" && v !== "")
			: [];
		const values = [...selected];
		if (typeof answer.answer === "string" && answer.answer !== "") values.push(answer.answer);
		return values.length > 0 ? `多选：${values.join("、")}` : "";
	}
	if (typeof answer.answer === "string" && answer.answer !== "") {
		const how = answer.kind === "custom" ? "自定义" : "选择";
		return `${how}：${answer.answer}`;
	}
	return "";
}

/**
 * 折叠行尾部的答案：每题一条（选择/自定义/多选），未答的在后面报题数，取消报「已拒绝」，
 * 校验失败报错误原文；都没有时退回结果正文的摘要。
 */
function answerTail(details: QuestionDetails, content: string, theme: Theme): string {
	if (typeof details.error === "string" && details.error !== "") {
		return theme.fg("error", summarizeText(content || details.error, 200));
	}
	if (details.cancelled) return theme.fg("dim", "已拒绝");
	const parts = readAnswers(details)
		.map(answerLabel)
		.filter((part) => part !== "");
	const unanswered = readUnanswered(details).length;
	if (unanswered > 0) parts.push(`未答 ${unanswered} 题`);
	if (parts.length === 0) return theme.fg("dim", summarizeText(content, ANSWER_COLUMNS) || "未回答");
	return theme.fg("dim", summarizeText(parts.join(" · "), ANSWER_COLUMNS));
}

/**
 * 展开态正文：按题列出问题、答案与备注。题库与答案按 questionIndex 对齐，题干以入参
 * 为准（答案里带着同样一份题干，回放时入参缺失才用它）；校验失败直接给模型看的错误原文。
 */
function expandedText(details: QuestionDetails, args: unknown, content: string, theme: Theme): string {
	if (typeof details.error === "string" && details.error !== "") return theme.fg("error", content || details.error);
	const questions = readQuestions(args);
	const answers = readAnswers(details);
	const byIndex = new Map<number, QuestionAnswer>();
	for (const [position, answer] of answers.entries()) {
		byIndex.set(typeof answer.questionIndex === "number" ? answer.questionIndex : position, answer);
	}
	const total = Math.max(questions.length, byIndex.size);
	const blocks: string[] = [];
	for (let i = 0; i < total; i++) {
		const q = questions[i];
		const a = byIndex.get(i);
		const lines: string[] = [];
		const title = (textOf(q?.question) || textOf(a?.question)).trim();
		if (title) lines.push(`${theme.fg("muted", "问题：")}${title}`);
		const label = a ? answerLabel(a) : "";
		lines.push(label ? label : theme.fg("dim", "未回答"));
		if (a?.notes) lines.push(`${theme.fg("muted", "备注：")}${a.notes}`);
		blocks.push(lines.join("\n"));
	}
	if (typeof details.globalNote === "string" && details.globalNote.trim() !== "") {
		blocks.push(`${theme.fg("muted", "备注：")}${details.globalNote}`);
	}
	if (details.cancelled) blocks.unshift(theme.fg("dim", "用户拒绝了这次提问"));
	return blocks.length > 0 ? blocks.join("\n\n") : content;
}

export function registerQuestionRenderer(pi: ExtensionAPI): void {
	pi.registerToolRenderer((toolName, next) => {
		// 解析链里返回值就是最终渲染器，不调 next() 不会往下走：非本工具必须交回。
		if (toolName !== "ask_user_question") return next();

		return {
			// 折叠行要贴左缘，与内置工具的 self shell 对齐；宿主在渲染前只读一次
			// renderShell，不随 ctrl+o 变化，所以展开态也走 self。
			renderShell: "self",

			renderCall(args, theme, ctx) {
				const c = ctx as unknown as RenderContext;
				// 折叠态这一行归结果槽（它带得上答案），调用头让位成 0 行。
				if (resultOwnsRow(c)) return makeText(c.lastComponent, "");
				return makeText(
					c.lastComponent,
					toolHeader(TOOL_LABEL_QUESTION, questionSummary(args), theme, statusDot(c, theme)),
				);
			},

			renderResult(result, { expanded, isPartial }, theme, ctx) {
				const c = ctx as unknown as RenderContext;
				const content = resultText(result);
				const details = readDetails(result.details);
				const summary = questionSummary(c.args);

				// 等待用户选择（或对话框打开中）：没有结果可画，状态点已经在闪。
				if (isPartial) return makeText(c.lastComponent, "");

				// 工具级失败（宿主设 isError）：错误压成尾巴，全文留给 ctrl+o。
				if (c.isError) {
					const tail = theme.fg("error", summarizeText(content, 200) || TOOL_ERR_GENERIC);
					if (!expanded) return collapsedRow(c, theme, TOOL_LABEL_QUESTION, summary, tail);
					return makeText(c.lastComponent, withResultLead(theme, tail));
				}

				const tail = answerTail(details, content, theme);
				if (!expanded) return collapsedRow(c, theme, TOOL_LABEL_QUESTION, summary, tail);
				const body = expandedText(details, c.args, content, theme);
				// 展开态里正文自带着色，styleLine 用恒等，避免整行再被压成暗色。
				return expandedStatBody(c, theme, `question\u0000${body}`, body, [], (line) => line);
			},
		};
	});
}
