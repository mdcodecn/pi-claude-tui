/**
 * CC turn footer: `✻ Worked for 45s`, dim, printed after every request that
 * took at least a second. Persisted via appendEntry so it survives reload and
 * resume.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import {
	normalizeTurnVerb,
	TURN_COMPLETION_VERBS_ZH,
	TURN_DEFAULT_VERB,
	turnFooterPhrase,
	UNIT_HOUR,
	UNIT_MINUTE,
	UNIT_SECOND,
} from "./messages.js";

// CC's past-tense turn verbs (dsh-tui transcript.ts TURN_COMPLETION_VERBS).
// 中文表在 messages.ts：过去时不靠词形变化，由 turnFooterPhrase 里的「了」承担。
const TURN_COMPLETION_VERBS = TURN_COMPLETION_VERBS_ZH;

// CC v2.1.234 prints the footer for every request, so the old 30s threshold is
// gone. Only sub-second turns are skipped: a "0s" footer is noise CC never shows.
const TURN_FOOTER_MIN_MS = 1_000;

// `45秒`, `1分23秒`, `2小时5分1秒` (dsh-tui formatTurnDuration).
export function formatTurnDuration(ms: number): string {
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

function sampleTurnVerb(): string {
	return TURN_COMPLETION_VERBS[Math.floor(Math.random() * TURN_COMPLETION_VERBS.length)] ?? TURN_DEFAULT_VERB;
}

interface TurnFooterData {
	ms: number;
	verb: string;
}

export function registerTurnFooter(pi: ExtensionAPI): void {
	// CC's footer is per request, not per LLM call: it appends one line when the
	// query completes. A pi `turn` is a single agent-loop iteration (one reply
	// plus its tools), so one request spans many turn_start/turn_end pairs — keying
	// the footer on turn_end printed one line per iteration.
	//
	// The request boundary is agent_start … agent_settled: the session runs the
	// initial prompt plus any retries, compaction, or queued follow-ups, then fires
	// a single agent_settled in its finally. Start the clock on the first
	// agent_start and settle exactly once, matching CC's one-line-per-request
	// semantics.
	let requestStartMs = 0;

	pi.on("agent_start", async () => {
		// Continuation runs keep the original start time, like CC's
		// loadingStartTimeRef, so the duration covers the whole request.
		if (!requestStartMs) requestStartMs = Date.now();
	});

	pi.on("agent_settled", async () => {
		if (!requestStartMs) return;
		const duration = Date.now() - requestStartMs;
		requestStartMs = 0;
		if (duration < TURN_FOOTER_MIN_MS) return;
		// CC samples a fresh random verb when it creates the completion message.
		pi.appendEntry<TurnFooterData>("cc-turn-footer", { ms: duration, verb: sampleTurnVerb() });
	});

	pi.registerEntryRenderer<TurnFooterData>("cc-turn-footer", (entry, _options, theme) => {
		const data = entry.data ?? { ms: 0, verb: TURN_DEFAULT_VERB };
		// One leading space puts the ✻ in the same column as the assistant bullet
		// (dsh-tui GUTTER).
		// verb 是持久化进会话历史的：旧会话存的是英文动词，拼进中文语序读不通，
		// 只影响历史回显，不回写数据。
		const phrase = turnFooterPhrase(normalizeTurnVerb(data.verb), formatTurnDuration(data.ms));
		return new Text(theme.fg("dim", ` ${phrase}`), 0, 0);
	});
}
