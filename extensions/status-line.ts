/**
 * CC status line: model / thinking level / git branch / context meter / cost /
 * session totals, via setFooter. 底部不显示项目路径；思考等级照旧显示，只是不再
 * 带「思考」这两个字的标签（用户要求）。Fields mirror CC's StatusLine; the
 * coloring does not — CC stays on dim/muted tokens, while this line gives each
 * datum its own hue from the coral/teal palette (status-colors.ts) and keeps
 * only chrome (separators, totals) muted. The context segment is a meter
 * (context-bar.ts) rather than CC's bare number, so headroom is legible before
 * auto-compact fires.
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { isExtraDetail } from "./commands.js";
import { getContextBarMode, getContextBarWidth, onContextBarChange, renderContextSegment } from "./context-bar.js";
import {
	formatCnyCost,
	STATUS_DETAIL_BADGE,
	STATUS_NO_MODEL,
	statusSessionTotals,
	thinkingLevelLabel,
	UNIT_HOUR,
	UNIT_MINUTE,
	UNIT_SECOND,
} from "./messages.js";
import { bold, resolveThemePalette } from "./palette.js";
import { piCoralTeal, statusPainter } from "./status-colors.js";

/**
 * Collapse a home-dir prefix to `~`, CC-style (getDisplayPath): only when the
 * path is actually under home, guarded by a `home + "/"` boundary. A bare
 * `cwd.replace(HOME ?? "", "~")` injects a stray leading `~` when HOME is
 * unset, because `replace("", "~")` matches at index 0.
 */
export function tildeHome(cwd: string): string {
	const home = homedir();
	if (!home) return cwd;
	if (cwd === home) return "~";
	if (cwd.startsWith(`${home}/`)) return `~${cwd.slice(home.length)}`;
	return cwd;
}

// Loose type for the assistant message usage we sum (avoids a direct pi-ai dependency).
interface AssistantUsage {
	usage: { cost: { total: number } };
}

// pi 的 usage.cost 以 USD 计价，状态栏按用户要求显示人民币。汇率为固定值，
// 可在 ~/.pi/agent/settings.json 用 ccCnyRate（正数）覆盖，默认 7.2。
// 读取结果缓存 5 秒（与 commands.ts / grouping.ts 相同的缓存策略），
// 改文件后无需重启即可生效。
const SETTINGS_KEY_CNY_RATE = "ccCnyRate";
const DEFAULT_USD_TO_CNY = 7.2;
const CNY_RATE_CACHE_TTL_MS = 5_000;
let cnyRateCache: { value: number; timestamp: number } | null = null;

function usdToCnyRate(): number {
	const now = Date.now();
	if (cnyRateCache && now - cnyRateCache.timestamp < CNY_RATE_CACHE_TTL_MS) return cnyRateCache.value;
	let rate = DEFAULT_USD_TO_CNY;
	try {
		const raw = JSON.parse(readFileSync(join(getAgentDir(), "settings.json"), "utf8"));
		const value = raw?.[SETTINGS_KEY_CNY_RATE];
		if (typeof value === "number" && Number.isFinite(value) && value > 0) rate = value;
	} catch {
		// 文件缺失或 JSON 无效时用默认汇率
	}
	cnyRateCache = { value: rate, timestamp: now };
	return rate;
}

/** <60秒 "N秒"，<1小时 "M分S秒"，其余 "H小时M分S秒"。 */
function formatDuration(ms: number): string {
	const totalSec = Math.floor(ms / 1000);
	if (totalSec < 60) return `${totalSec}${UNIT_SECOND}`;
	const hours = Math.floor(totalSec / 3600);
	const mins = Math.floor((totalSec % 3600) / 60);
	const secs = totalSec % 60;
	if (hours < 1) return `${mins}${UNIT_MINUTE}${secs}${UNIT_SECOND}`;
	return `${hours}${UNIT_HOUR}${mins}${UNIT_MINUTE}${secs}${UNIT_SECOND}`;
}

export function registerStatusLine(pi: ExtensionAPI): void {
	// Repaint hook for the context meter: /cc-context and compaction both change
	// what the segment should show, and neither necessarily triggers a redraw on
	// its own. Assigned when the footer factory runs, cleared on dispose.
	let repaint: () => void = () => {};

	// 思考等级是会话级状态，不是每条消息的值：它一变就重绘，否则模型旁边的
	// 等级会一直显示旧值。
	pi.on("thinking_level_select", async () => repaint());

	// After compaction pi reports tokens as null (it refuses to trust the
	// pre-compaction estimate), so repaint to `ctx ?` immediately rather than
	// keeping the stale percentage until the next message.
	pi.on("session_compact", async () => repaint());

	pi.on("session_start", async (_event, ctx) => {
		if (ctx.mode !== "tui") return;

		// Session totals: wall-clock plus a user-turn counter. Cost, duration and
		// turns must share one baseline — CC seeds them together on resume
		// (setCostStateForRestore adjusts startTime = Date.now() - lastDuration).
		// Seeding cost from history but starting the clock at the resume moment makes
		// the same line contradict itself, so on resume seed turns from the user
		// messages already in the branch and anchor the clock to the earliest entry.
		//
		// message_end with role "user" fires once per submitted prompt, not per LLM
		// turn, so it isn't inflated by tools, retries, or compaction.
		let cost = 0;
		let turns = 0;
		let earliestMs = Date.now();
		for (const e of ctx.sessionManager.getBranch()) {
			if (e.type === "message" && e.message.role === "assistant") {
				cost += (e.message as unknown as AssistantUsage).usage.cost.total;
			}
			if (e.type === "message" && e.message.role === "user") {
				turns += 1;
			}
			// SessionEntryBase.timestamp is an ISO string.
			if (typeof e.timestamp === "string") {
				const t = Date.parse(e.timestamp);
				if (Number.isFinite(t) && t < earliestMs) earliestMs = t;
			}
		}
		const sessionStartMs = earliestMs;

		pi.on("message_end", async (event) => {
			// Optional-chain the whole path: a failure-path assistant message may
			// carry no usage, and handlers must not throw in the event bus.
			if (event.message?.role === "assistant") {
				cost += (event.message as { usage?: { cost?: { total?: number } } }).usage?.cost?.total ?? 0;
			} else if (event.message?.role === "user") {
				turns += 1;
			}
			// The context estimate moves with every settled reply; without this the
			// meter and the cost/turn totals could sit stale until an unrelated redraw.
			repaint();
		});

		ctx.ui.setFooter((tui, theme, footerData) => {
			const unsub = footerData.onBranchChange(() => tui.requestRender());
			repaint = () => tui.requestRender();
			onContextBarChange(repaint);
			return {
				dispose: () => {
					unsub();
					onContextBarChange(null);
					repaint = () => {};
				},
				invalidate() {},
				render(width: number): string[] {
					const model = ctx.model?.id ?? STATUS_NO_MODEL;
					// 思考等级只对推理模型显示；从 pi 取而不是 ctx —— ctx 在 session_start
					// 时就固定了，shift+tab / /thinking 改过之后会拿到旧值。
					const thinking = ctx.model?.reasoning === true ? pi.getThinkingLevel() : undefined;
					const branch = footerData.getGitBranch();
					const usage = ctx.getContextUsage();
					// getContextUsage resolves the model's window; the explicit fallback
					// covers the pre-model frame where it returns undefined.
					const contextWindow = usage?.contextWindow ?? ctx.model?.contextWindow ?? 0;

					// One painter per render: resolveThemePalette syncs palette.ts's color
					// mode (256color terminals get cube indices), and the scheme picks the
					// raw hues or their light-theme shade.
					const tint = statusPainter(resolveThemePalette(theme).scheme);
					const muted = tint(piCoralTeal.text.muted);
					const separator = tint(piCoralTeal.separator);

					// Depends only on session state, so it is computed once per render.
					const contextSegment = renderContextSegment(
						{
							tokens: usage?.tokens,
							window: contextWindow,
							mode: getContextBarMode(),
							width: getContextBarWidth(),
							detailed: isExtraDetail(),
						},
						{
							dim: muted,
							label: tint(piCoralTeal.accent.dimTeal),
							track: separator,
							healthy: tint(piCoralTeal.context.healthy),
							warning: tint(piCoralTeal.context.warning),
							high: tint(piCoralTeal.context.high),
							critical: tint(piCoralTeal.context.critical),
						},
					);

					const assemble = (withBranch: boolean, withThinking: boolean): string => {
						// The model is the line's anchor: bold + coral, so it reads first.
						const parts: string[] = [bold(tint(piCoralTeal.semantic.model)(model))];
						if (withThinking && thinking !== undefined) {
							// 只留等级本身，不再带「思考」这两个字的标签（用户要求）；
							// level 是宿主值（off/low/medium/high），只在显示这一步转成中文。
							const label = thinkingLevelLabel(thinking);
							parts.push(thinking === "off" ? muted(label) : tint(piCoralTeal.accent.teal)(label));
						}
						if (withBranch && branch) parts.push(tint(piCoralTeal.semantic.branch)(`⎇ ${branch}`));
						if (contextSegment) parts.push(contextSegment);
						if (cost > 0) parts.push(tint(piCoralTeal.semantic.cost)(formatCnyCost(cost, usdToCnyRate())));
						// Session totals; hidden on a fresh session before the first turn
						// completes.
						if (turns > 0) {
							const total = formatDuration(Date.now() - sessionStartMs);
							parts.push(muted(statusSessionTotals(total, turns)));
						}
						// extra detail (≈ CC verbose) can flood the screen with thousands of lines
						// per frame, so the status line must show it; otherwise the user cannot tell
						// where the flood comes from. CC has no verbose segment here — this is ours,
						// kept on the quiet dim-teal accent because the ladder hues mean "act".
						if (isExtraDetail()) parts.push(tint(piCoralTeal.accent.dimTeal)(STATUS_DETAIL_BADGE));

						return parts.join(separator(" · "));
					};

					// 窄终端：先丢 git 分支，再丢思考等级，最后才截断。行尾被切掉丢的正好
					// 是本扩展加上的 context meter（外加 cost 与 totals），所以降级要保住这一段。
					let line = assemble(true, true);
					if (visibleWidth(line) > width) line = assemble(false, true);
					if (visibleWidth(line) > width) line = assemble(false, false);
					return [truncateToWidth(line, width, "")];
				},
			};
		});
	});
}
