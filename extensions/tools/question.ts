/**
 * ask_user_question 工具的一行折叠。
 *
 * 该工具由 ask-user-question 扩展注册，同名 registerTool 抢不到它（宿主收集工具时
 * 先注册者赢），所以走 registerToolRenderer 只换渲染、不碰 execute，做法与 lsp.ts、
 * subagent.ts 一致。折叠态整条调用占一行 `⏺ 提问(用哪个方案？)  选择：方案 A`，
 * ctrl+o 展开才显示答案原文与选项列表（选中的打勾）。行的拼法复用 builtins.ts 的
 * 折叠件。
 *
 * 等待用户选择期间没有结果，折叠态只有调用头一行（状态点闪烁），结果到达后由结果槽
 * 认领这一行。答案从 details 读：`answer` + `wasCustom` / `wasChat`；拒绝或工具报错
 * （非交互模式）没有答案，退回结果正文的摘要。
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

/** 宿主给 ask_user_question 的入参。 */
interface QuestionParams {
	question?: string;
	options?: QuestionOption[];
}

interface QuestionOption {
	label?: string;
	description?: string;
}

/** 工具结果 details：答案与它的来源（选项 / 自定义输入 / 转去讨论）。 */
interface QuestionDetails {
	question?: string;
	answer?: string | null;
	wasCustom?: boolean;
	wasChat?: boolean;
}

/** 答案摘要最多占多少显示列。 */
const ANSWER_COLUMNS = 60;

function readParams(args: unknown): QuestionParams {
	return (typeof args === "object" && args !== null ? args : {}) as QuestionParams;
}

function readDetails(details: unknown): QuestionDetails {
	return (typeof details === "object" && details !== null ? details : {}) as QuestionDetails;
}

/** 括号里的摘要：问题本身压成一行；没有问题时留空。 */
function questionSummary(args: unknown): string {
	const question = readParams(args).question;
	return typeof question === "string" ? summarizeText(question, 60) : "";
}

/**
 * 折叠行尾部的答案：选择/自定义输入给出选择方式与文本，转去讨论只报「讨论」，
 * 拒绝或工具报错（非交互模式）没有答案，退回结果正文的摘要。
 */
function answerTail(details: QuestionDetails, content: string, theme: Theme): string {
	if (details.wasChat) return theme.fg("dim", "讨论");
	if (typeof details.answer === "string" && details.answer !== "") {
		const how = details.wasCustom ? "自定义" : "选择";
		return theme.fg("dim", `${how}：${summarizeText(details.answer, ANSWER_COLUMNS)}`);
	}
	if (content.startsWith("用户拒绝回答这些问题")) return theme.fg("dim", "已拒绝");
	return theme.fg("dim", summarizeText(content, ANSWER_COLUMNS) || "未回答");
}

/** 展开态的一行选项：选中的打绿勾，描述用暗色接在后面。 */
function optionLine(option: QuestionOption, index: number, answer: string | null, theme: Theme): string {
	const label = typeof option.label === "string" ? option.label : "";
	const mark = answer !== null && label === answer ? theme.fg("success", "✓") : " ";
	const description =
		typeof option.description === "string" && option.description !== ""
			? ` ${theme.fg("dim", `· ${option.description}`)}`
			: "";
	return `${mark} ${index + 1}. ${label}${description}`;
}

/** 展开态的选项行：参数里没有选项时为空（拒绝、非交互报错等）。 */
function optionLines(args: unknown, answer: string | null, theme: Theme): string[] {
	const options = readParams(args).options;
	if (!Array.isArray(options)) return [];
	return options.map((option, index) => optionLine(option, index, answer, theme));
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
				const answer = typeof details.answer === "string" ? details.answer : null;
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
				const stat = theme.fg("toolOutput", content);
				return expandedStatBody(
					c,
					theme,
					`question\u0000${stat}`,
					stat,
					optionLines(c.args, answer, theme),
					(line) => line,
				);
			},
		};
	});
}
