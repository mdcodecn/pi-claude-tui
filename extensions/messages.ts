/**
 * 界面文案集中表（中文）。
 *
 * 本扩展过去把英文串直接写在各渲染模块里，改一次文案要翻遍 11 个文件。
 * 现在凡是会显示给用户的文字都收到这里，渲染层只负责取用与上色；语序、
 * 标点、全角/半角的选择也在这里统一。
 *
 * 收录原则：
 * - 只收「显示串」。功能值一律留在原模块，不在本表出现，包括：宿主 API 的
 *   枚举与事件名（"session_start"、"tui"、"info"/"error" 通知级别）、
 *   工具注册名与入参字段名（"read"、args.path）、主题 id（"claude-code-dark"）、
 *   命令名与子命令参数（/cc-tools group on|off|toggle）、设置键名、
 *   以及用于匹配宿主输出的哨兵串与正则。
 * - 宿主数据值（thinking level 的 off/low/medium/high、上下文模式 bar/text/off）
 *   在显示时经本表的标签映射转成中文，比较与持久化仍用英文原值。
 * - 中文没有单复数形态，原先 `count === 1 ? "line" : "lines"` 一类的分支
 *   在这里退化为固定量词；相关调用点的复数判断需一并删除。
 * - 单位与品牌词保留原样：tokens、k/M 缩写、百分比、终端快捷键（ctrl+o）、
 *   pi agent 字标、Claude、MCP。
 */

// ---------------------------------------------------------------------------
// 时间单位
// ---------------------------------------------------------------------------

/** 时长后缀。中文不需要 "1m 5s" 里的空格，省下的列数留给其余字段。 */
export const UNIT_HOUR = "小时";
export const UNIT_MINUTE = "分";
export const UNIT_SECOND = "秒";

// ---------------------------------------------------------------------------
// 启动横幅 banner.ts
// ---------------------------------------------------------------------------

/** 默认欢迎语。BannerInfo.welcome 目前没有任何来源写入，运行时恒走这个默认值。 */
export const BANNER_WELCOME = "欢迎回来！";

/** 右栏分区标题。 */
export const BANNER_SECTION_EXTENSIONS = "扩展";
export const BANNER_SECTION_SKILLS = "技能";

/** 列表放不下时的溢出尾巴，替代英文 "+N more"。 */
export function bannerMoreItems(hidden: number): string {
	return `+${hidden} 项`;
}

/** 恢复会话的身份行前缀，替代 "resumed"。 */
export const BANNER_RESUMED_PREFIX = "已恢复";

// ---------------------------------------------------------------------------
// 加载动画行 spinner.ts
// ---------------------------------------------------------------------------

/**
 * CC spinnerVerbs.ts SPINNER_VERBS 的中文对应表，与英文表逐条一一对应
 * （共 187 条，条目数刻意保持不变，以免改变随机分布）。每行注释保留原英文，
 * 便于回查语气是否走样。显示形态是「动词…」，由 buildSpinnerLine 追加省略号。
 */
export const SPINNER_VERBS_ZH = [
	"办事", // Accomplishing
	"出招", // Actioning
	"落地", // Actualizing
	"搭架构", // Architecting
	"烘焙", // Baking
	"传送", // Beaming
	"扭摆", // Beboppin'
	"绕晕", // Befuddling
	"翻涌", // Billowing
	"焯水", // Blanching
	"吹牛", // Bloviating
	"蹦迪", // Boogieing
	"走流程", // Boondoggling
	"轻戳", // Booping
	"自举", // Bootstrapping
	"冲泡", // Brewing
	"分面团", // Bunning
	"打洞", // Burrowing
	"计算", // Calculating
	"腻歪", // Canoodling
	"熬糖色", // Caramelizing
	"倾泻", // Cascading
	"弹射", // Catapulting
	"动脑", // Cerebrating
	"通灵", // Channeling
	"引渡", // Channelling
	"编排", // Choreographing
	"搅打", // Churning
	"念咒", // Clauding
	"汇聚", // Coalescing
	"思索", // Cogitating
	"理顺", // Combobulating
	"谱写", // Composing
	"运算", // Computing
	"调配", // Concocting
	"斟酌", // Considering
	"冥想", // Contemplating
	"掌勺", // Cooking
	"手作", // Crafting
	"创造", // Creating
	"猛算", // Crunching
	"结晶", // Crystallizing
	"培育", // Cultivating
	"破译", // Deciphering
	"合议", // Deliberating
	"定夺", // Determining
	"磨蹭", // Dilly-dallying
	"搅乱", // Discombobulating
	"干活", // Doing
	"涂画", // Doodling
	"淋酱", // Drizzling
	"退潮", // Ebbing
	"促成", // Effecting
	"讲透", // Elucidating
	"润色", // Embellishing
	"施法", // Enchanting
	"畅想", // Envisioning
	"蒸发", // Evaporating
	"发酵", // Fermenting
	"瞎拨弄", // Fiddle-faddling
	"腾挪", // Finagling
	"火焗", // Flambéing
	"唠嗑", // Flibbertigibbeting
	"流淌", // Flowing
	"问懵", // Flummoxing
	"扑腾", // Fluttering
	"锻造", // Forging
	"成型", // Forming
	"撒欢", // Frolicking
	"抹奶油", // Frosting
	"闲逛", // Gallivanting
	"疾驰", // Galloping
	"点缀", // Garnishing
	"生成", // Generating
	"比划", // Gesticulating
	"发芽", // Germinating
	"翻仓库", // Gitifying
	"上头", // Grooving
	"阵风", // Gusting
	"合声", // Harmonizing
	"散列", // Hashing
	"孵化", // Hatching
	"放牧", // Herding
	"按喇叭", // Honking
	"一片乱", // Hullaballooing
	"超空间跃迁", // Hyperspacing
	"起意", // Ideating
	"想象", // Imagining
	"即兴", // Improvising
	"孵育", // Incubating
	"推断", // Inferring
	"灌注", // Infusing
	"电离", // Ionizing
	"跳吉舞", // Jitterbugging
	"切细丝", // Julienning
	"揉面", // Kneading
	"发面", // Leavening
	"悬浮", // Levitating
	"磨洋工", // Lollygagging
	"显化", // Manifesting
	"腌制", // Marinating
	"兜圈子", // Meandering
	"变形", // Metamorphosing
	"喷雾", // Misting
	"太空步", // Moonwalking
	"溜达", // Moseying
	"盘算", // Mulling
	"集结", // Mustering
	"出神", // Musing
	"雾化", // Nebulizing
	"筑巢", // Nesting
	"读报", // Newspapering
	"瞎琢磨", // Noodling
	"成核", // Nucleating
	"绕轨", // Orbiting
	"指挥", // Orchestrating
	"渗透", // Osmosing
	"巡视", // Perambulating
	"滴滤", // Percolating
	"细读", // Perusing
	"论道", // Philosophising
	"光合作用", // Photosynthesizing
	"授粉", // Pollinating
	"思量", // Pondering
	"说教", // Pontificating
	"猛扑", // Pouncing
	"沉淀", // Precipitating
	"变戏法", // Prestidigitating
	"处理", // Processing
	"校样", // Proofing
	"扩散", // Propagating
	"拾掇", // Puttering
	"犯难", // Puzzling
	"量子化", // Quantumizing
	"炫技", // Razzle-dazzling
	"闹腾", // Razzmatazzing
	"复位", // Recombobulating
	"织网", // Reticulating
	"归巢", // Roosting
	"反刍", // Ruminating
	"爆炒", // Sautéing
	"窜动", // Scampering
	"搬运", // Schlepping
	"奔走", // Scurrying
	"调味", // Seasoning
	"使坏", // Shenaniganing
	"抖肩", // Shimmying
	"小火慢炖", // Simmering
	"开溜", // Skedaddling
	"起稿", // Sketching
	"蛇行", // Slithering
	"压扁", // Smooshing
	"单脚跳", // Sock-hopping
	"探洞", // Spelunking
	"打转", // Spinning
	"抽芽", // Sprouting
	"焖煮", // Stewing
	"升华", // Sublimating
	"旋绕", // Swirling
	"俯冲", // Swooping
	"共生", // Symbioting
	"合成", // Synthesizing
	"回火", // Tempering
	"思考", // Thinking
	"打雷", // Thundering
	"摆弄", // Tinkering
	"胡闹", // Tomfoolering
	"倒腾", // Topsy-turvying
	"易容", // Transfiguring
	"嬗变", // Transmuting
	"拧转", // Twisting
	"起伏", // Undulating
	"舒展", // Unfurling
	"抽丝", // Unravelling
	"找感觉", // Vibing
	"摇摆走", // Waddling
	"游荡", // Wandering
	"扭曲", // Warping
	"叫啥来着", // Whatchamacalliting
	"打涡", // Whirlpooling
	"嗡嗡转", // Whirring
	"打发", // Whisking
	"瞎晃", // Wibbling
	"上班", // Working
	"掰扯", // Wrangling
	"刨橙皮", // Zesting
	"走之字", // Zigzagging
] as const;

/** 随机取值失败时的兜底动词，以及旧会话恢复时的默认动词。 */
export const SPINNER_FALLBACK_VERB = "上班";

/** 思考状态阶梯，对应英文 thinking → almost done thinking。 */
export const SPINNER_THINKING = "思考中";
export const SPINNER_THINKING_MORE = "继续思考";
export const SPINNER_THINKING_SOME_MORE = "还在思考";
export const SPINNER_THINKING_ALMOST_DONE = "快想好了";

/** 思考块结束后的过去式：`已思考 N 秒`。 */
export function spinnerThoughtFor(seconds: number): string {
	return `已思考 ${seconds} ${UNIT_SECOND}`;
}

/** 下游 token 数段落。tokens 是行业通用词，保留英文。 */
export function spinnerTokens(count: string): string {
	return `↓ ${count} tokens`;
}

/** 推理强度后缀，拼在「思考中」之后，如「思考中（high 强度）」。 */
export function spinnerEffortSuffix(level: string): string {
	return `（${level} 强度）`;
}

// ---------------------------------------------------------------------------
// 回合页脚 turn-footer.ts
// ---------------------------------------------------------------------------

/**
 * 回合完成动词（中文取「动词词根」形态，由 turnFooterPhrase 追加「了」，
 * 读作「✻ 忙活了 45 秒」）。对应英文 TURN_COMPLETION_VERBS。
 */
export const TURN_COMPLETION_VERBS_ZH = [
	"完工", // Baked
	"冲泡", // Brewed
	"搅打", // Churned
	"琢磨", // Cogitated
	"烹制", // Cooked
	"嚼碎", // Crunched
	"爆炒", // Sautéed
	"忙活", // Worked
] as const;

/** 兜底动词，与英文 "Worked" 同位。 */
export const TURN_DEFAULT_VERB = "忙活";

/**
 * 老会话把英文动词持久化进了 transcript（appendEntry 的 data.verb）。
 * 「Worked了 45 秒」这种中英硬拼读不通，遇到纯 ASCII 的旧值就退回默认动词。
 * 只影响历史回显，不改动已存数据。
 */
export function normalizeTurnVerb(verb: string): string {
	return /^[\x00-\x7F]+$/.test(verb) ? TURN_DEFAULT_VERB : verb;
}

/** 页脚整句（不含用于对齐 GUTTER 的前导空格）。 */
export function turnFooterPhrase(verb: string, duration: string): string {
	return `✻ ${verb}了 ${duration}`;
}

// ---------------------------------------------------------------------------
// 状态栏 status-line.ts / 上下文计量 context-bar.ts
// ---------------------------------------------------------------------------

/** 还没挂上模型时的占位。 */
export const STATUS_NO_MODEL = "未选择模型";

/** 推理状态徽章名。 */
export const STATUS_THINKING_BADGE = "思考";

/** extra detail（≈ CC verbose）开启时的标记。 */
export const STATUS_DETAIL_BADGE = "详细";

/** 会话累计用时 + 回合数，如 `45秒 · 3 轮`。中文无复数，量词固定。 */
export function statusSessionTotals(duration: string, turns: number): string {
	return `${duration} · ${turns} 轮`;
}

/**
 * USD 金额 → 人民币显示串，如 `¥0.36`。不足一分（¥0.01）的金额保留两位
 * 有效数字（如 `¥0.0036`），避免便宜模型下满屏 ¥0.00；与 codemode 的单次
 * 调用成本格式一致。符号用半角 ¥：全角 ￥ 占两列，会破坏宽度计算。
 */
export function formatCnyCost(usd: number, rate: number): string {
	const cny = usd * rate;
	return `¥${cny >= 0.01 ? cny.toFixed(2) : cny.toPrecision(2)}`;
}

/**
 * 宿主 getThinkingLevel() 返回的英文值 → 显示标签。
 * 未收录的值原样显示，避免升级新增档位时状态栏突然变空白。
 */
const THINKING_LEVEL_LABELS: Record<string, string> = {
	off: "关闭",
	none: "无",
	minimal: "极简",
	low: "低",
	medium: "中",
	high: "高",
};

export function thinkingLevelLabel(level: string): string {
	return THINKING_LEVEL_LABELS[level] ?? level;
}

/** 上下文计量段的标签，替代英文 "ctx"。 */
export const CONTEXT_LABEL = "上下文";

/** 刚压缩完、宿主给不出可信估计时显示的占位符。 */
export const CONTEXT_UNKNOWN = "?";

// ---------------------------------------------------------------------------
// 思考块 thinking.ts
// ---------------------------------------------------------------------------

export const THINKING_TITLE = "∴ 思考中…";

/** alt+t 切换后的通知：`思考块：已展开` / `思考块：已隐藏`。 */
export const THINKING_STATE_EXPANDED = "已展开";
export const THINKING_STATE_HIDDEN = "已隐藏";

export function thinkingToggleNotice(expanded: boolean): string {
	return `思考块：${expanded ? THINKING_STATE_EXPANDED : THINKING_STATE_HIDDEN}`;
}

/** 快捷键面板里的说明（会出现在宿主的按键列表里）。 */
export const THINKING_SHORTCUT_DESC = "切换思考块显示（CC 风格）";

// ---------------------------------------------------------------------------
// 命令与通知 commands.ts
// ---------------------------------------------------------------------------

/** 命令面板描述。命令名本身保持英文，翻译会破坏可用性。 */
export const CMD_DESC_TOOLS = "控制 CC 工具界面：分组、额外详情";
export const CMD_DESC_THEME = "选择 Claude Code 主题";
export const CMD_DESC_CONTEXT = "上下文计量：bar | text | percent | off，宽度 N";
export const CMD_DESC_SPINNER = "查看 CC 加载动画配置";

/** 开关状态显示值（持久化与参数解析仍用 "on"/"off"）。 */
export const TOGGLE_ON = "已开启";
export const TOGGLE_OFF = "已关闭";

/** 布尔 → 中文开关标签。 */
export function toggleLabel(on: boolean): string {
	return on ? TOGGLE_ON : TOGGLE_OFF;
}

/** /cc-tools status 的两行状态 + 两行用法示例（用法行含命令名，保持原样）。 */
export const CMD_TOOLS_STATUS_HEAD_GROUPING = "工具分组：";
export const CMD_TOOLS_STATUS_HEAD_DETAIL = "额外详情：";
export const CMD_TOOLS_STATUS_DETAIL_HINT = "（/cc-tools detail on|off|toggle）";
export const CMD_TOOLS_USAGE_GROUP = "  /cc-tools group on|off|toggle";
export const CMD_TOOLS_USAGE_DETAIL = "  /cc-tools detail on|off|toggle";

/** 子命令取值 on/off → 中文标签；非法值原样回显。 */
export function toggleValueLabel(value: string): string {
	if (value === "on") return TOGGLE_ON;
	if (value === "off") return TOGGLE_OFF;
	return value;
}

/** 未知子命令的报错。 */
export function unknownOptionNotice(sub: string, command: string): string {
	return `未知选项 "${sub}"，可以试试 /${command} status。`;
}

/** /cc-theme 选择框标题。 */
export const THEME_PICKER_TITLE = "Claude Code 主题";

export function themePickerTitleWithCurrent(current: string): string {
	return `Claude Code 主题（当前：${current}）`;
}

export function themeSwitchFailedNotice(reason: string): string {
	return `主题切换失败：${reason}`;
}

export function themeNowNotice(name: string): string {
	return `当前主题：${name}`;
}

/** /cc-context 状态与提示。模式值 bar/text/percent/off 是命令参数，显示时另做映射。 */
export const CMD_CONTEXT_HEAD = "上下文计量：";
export const CMD_CONTEXT_WIDTH_HEAD = "（宽度 ";
export const CMD_CONTEXT_WIDTH_TAIL = "）";
export const CMD_CONTEXT_USAGE_BAR = "  /cc-context bar | text | percent | off";
export const CMD_CONTEXT_USAGE_WIDTH = "  /cc-context width 4-40";

const CONTEXT_MODE_LABELS: Record<string, string> = {
	bar: "进度条",
	text: "纯文本",
	percent: "仅百分比",
	off: "关闭",
};

export function contextModeLabel(mode: string): string {
	return CONTEXT_MODE_LABELS[mode] ?? mode;
}

export function contextWidthUsageNotice(min: number, max: number): string {
	return `用法：/cc-context width ${min}-${max}`;
}

export function contextBarWidthNotice(width: number): string {
	return `上下文条宽度：${width}`;
}

/** /cc-spinner 的配置回显。帧字符与毫秒数属实现细节，原样保留。 */
export const SPINNER_INFO_NOTICE = "加载动画：CC 帧 (· ✢ ✳ ✶ ✻ ✽)，120 毫秒，约 190 个趣味动词";

// ---------------------------------------------------------------------------
// 工具调用与结果 tools/builtins.ts
// ---------------------------------------------------------------------------

/**
 * 工具头显示名。case 侧的注册名（read/bash/…）留在各工具里不动，这里只给
 * 显示形态。write/edit 的差异沿用 CC：edit 头部说「更新」，分组 glance 说「编辑」。
 */
export const TOOL_LABEL_READ = "读取";
export const TOOL_LABEL_BASH = "执行";
export const TOOL_LABEL_SEARCH = "搜索";
export const TOOL_LABEL_FIND = "查找";
export const TOOL_LABEL_LIST = "列出";
export const TOOL_LABEL_WRITE = "写入";
export const TOOL_LABEL_CREATE = "新建";
export const TOOL_LABEL_UPDATE = "更新";
export const TOOL_LABEL_EDIT = "编辑";
export const TOOL_LABEL_MCP = "MCP";
export const TOOL_LABEL_SUBAGENT = "子代理";
export const TOOL_LABEL_DIAGNOSE = "诊断";
/** codemode 跑的是模型写的脚本，头部按脚本说，比工具名更好认。 */
export const TOOL_LABEL_CODEMODE = "脚本";
/** ask_user_question 的头部：折叠行只说「提问」，问题本身在括号里。 */
export const TOOL_LABEL_QUESTION = "提问";

/** subagent 的并行/链式模式没有单一 agent 名可报，括号里只放数量。 */
export function subagentTasks(count: number): string {
	return `${count} 个任务`;
}

export function subagentSteps(count: number): string {
	return `${count} 步`;
}

/** 折叠行尾部的轮次，接在子步骤摘要之后。 */
export function subagentTurns(count: number): string {
	return `${count} 轮`;
}

/** 多任务标题行的总量：各任务自己的账落在子任务行上，标题只报合计。 */
export function subagentTotalTurns(count: number): string {
	return `共 ${count} 轮`;
}

/** 链式子任务行的步骤前缀，与展开态的段头同一形态。 */
export function subagentStepLabel(step: number): string {
	return `步骤 ${step}`;
}

/** 子任务还没开跑（并行排队中、链式后续步骤）。 */
export const SUBAGENT_PENDING = "等待中";

/** 运行中子任务行的当前动作前缀。 */
export const SUBAGENT_ACTION = "▸";

/** pi-subagents 0.90 的新形态：工作流、后台运行与新的终态。 */
export const SUBAGENT_WORKFLOW = "工作流";
export const SUBAGENT_ASYNC = "后台运行";
export const SUBAGENT_PAUSED = "已暂停";
export const SUBAGENT_STOPPED = "已停止";
export const SUBAGENT_DETACHED = "已转后台";
/** 子任务正常结束但没有任何文本输出。 */
export const SUBAGENT_NO_OUTPUT = "无文本输出";

/** 子任务非零退出码（没有别的错误文本时报这个）。 */
export function subagentExitCode(code: number): string {
	return `退出码 ${code}`;
}

/** bg_wait 的折叠行：等的是什么、等到了什么。 */
export const TOOL_LABEL_WAIT = "等待";
export const BG_WAIT_TIMEOUT = "超时";
export const BG_WAIT_YIELD_SUPERVISOR = "让出 · 等主管回复";
export const BG_WAIT_YIELD_INPUT = "让出 · 等用户输入";
export const BG_WAIT_IDLE = "无后台任务";

export function bgWaitRemaining(count: number): string {
	return `仍在跑 ${count} 个`;
}

export function bgWaitCompleted(count: number): string {
	return `完成 ${count} 个`;
}

/** 流式进行中的结果行。 */
export const TOOL_PROGRESS_READ = "读取中…";
export const TOOL_PROGRESS_BASH = "执行中…";
export const TOOL_PROGRESS_SEARCH = "搜索中…";
export const TOOL_PROGRESS_FIND = "查找中…";
export const TOOL_PROGRESS_LIST = "列出中…";
export const TOOL_PROGRESS_WRITE = "写入中…";
export const TOOL_PROGRESS_EDIT = "编辑中…";
export const TOOL_PROGRESS_CODEMODE = "脚本运行中…";

/** 结果为空时的说明。 */
export const TOOL_EMPTY_GREP = "无匹配";
export const TOOL_EMPTY_FIND = "无匹配文件";
export const TOOL_EMPTY_LS = "空目录";
export const TOOL_EMPTY_DIAGNOSE = "无诊断";

/** 失败兜底（宿主没带回文本报错时才用）。 */
export const TOOL_ERR_GENERIC = "出错";
export const TOOL_ERR_READ = "读取文件失败";
export const TOOL_ERR_SEARCH = "搜索失败";
export const TOOL_ERR_FIND = "查找失败";
export const TOOL_ERR_LIST = "列目录失败";

/** bash 非零退出码。 */
export function toolExitCode(code: number): string {
	return `退出码 ${code}`;
}

/** 命令跑完但一行输出都没有。 */
export const TOOL_NO_OUTPUT = "（无输出）";

/** read 命中图片结果时的提示。Claude 是品牌词，保留。 */
export const TOOL_IMAGE_DETECTED = "[已检测到图片数据并发送给 Claude]";

/** read 结果被宿主截断时缀在统计行后。 */
export const TOOL_TRUNCATED_SUFFIX = "（已截断）";

/** 统计行。数量片段由调用方着色后传入，本表只管语序。 */
export function toolStatRead(boldCount: string): string {
	return `读取 ${boldCount} 行`;
}

export function toolStatFoundFiles(boldCount: string): string {
	return `找到 ${boldCount} 个文件`;
}

export function toolStatFiles(boldCount: string): string {
	return `${boldCount} 个文件`;
}

export function toolStatEntries(boldCount: string): string {
	return `${boldCount} 个条目`;
}

export function toolStatLines(boldCount: string): string {
	return `${boldCount} 行`;
}

/**
 * bash 折叠行的结果摘要。数量片段由调用方着色后传入；失败时带上退出码，
 * 输出正文留给 ctrl+o。
 */
export function toolStatBash(boldCount: string, exitCode: number | null): string {
	const stat = `${boldCount} 行输出`;
	return exitCode !== null ? `${toolExitCode(exitCode)}，${stat}` : stat;
}

/**
 * lsp_diagnostics 折叠行的结果摘要：按严重级别列出非零计数，形态 `2 错误 · 1 警告`。
 * 计数是从 pi-lsp 渲染出的文本里数出来的，它只详列前 20 条，剩下的合成一句
 * 「… N more diagnostics」且级别未知，单列成「另有 N 条」。数量片段沿用其余
 * toolStat* 的规矩：原数交给调用方着色，本表只管语序。
 */
export function toolStatDiagnose(
	counts: { error: number; warning: number; info: number; hint: number; unlisted: number },
	styleCount: (count: number) => string,
): string {
	const parts: string[] = [];
	if (counts.error > 0) parts.push(`${styleCount(counts.error)} 错误`);
	if (counts.warning > 0) parts.push(`${styleCount(counts.warning)} 警告`);
	if (counts.info > 0) parts.push(`${styleCount(counts.info)} 信息`);
	if (counts.hint > 0) parts.push(`${styleCount(counts.hint)} 提示`);
	if (counts.unlisted > 0) parts.push(`另有 ${styleCount(counts.unlisted)} 条`);
	return parts.join(" · ");
}

/** 流式期间挂在调用头尾的行数：`（3 行）`。 */
export function toolLiveLineCount(count: number): string {
	return `（${count} 行）`;
}

/**
 * codemode 折叠行的结果摘要：脚本里跑了几次嵌套工具调用、输出多少行。
 * 数量片段由调用方着色后传入，本表只管语序；两项都为 0 时是空串。
 */
export function toolStatCodemode(
	counts: { calls: number; lines: number },
	styleCount: (count: number) => string,
): string {
	const parts: string[] = [];
	if (counts.calls > 0) parts.push(`${styleCount(counts.calls)} 次调用`);
	if (counts.lines > 0) parts.push(`${styleCount(counts.lines)} 行输出`);
	return parts.join(" · ");
}

export function toolStatWrote(boldCount: string, boldPath: string): string {
	return `已写入 ${boldPath}，共 ${boldCount} 行`;
}

/** write/edit 在没有统计文案时顶上的兜底。 */
export const TOOL_STAT_WRITTEN = "已写入";
export const TOOL_STAT_APPLIED = "已应用";

/** 调用头的参数摘要。字段名（pattern/path）本身不显示，标签才是文案。 */
export function callSummaryPattern(pattern: string): string {
	return `模式："${pattern}"`;
}

export function callSummaryPath(path: string): string {
	return `，路径："${path}"`;
}

/** find / glance 行里 `"foo" 在 src` 的连接词。 */
export function callSummaryInPath(path: string): string {
	return ` 在 ${path}`;
}

/** 折叠预览尾部：`… 还有 N 行`。 */
export function moreLines(count: number): string {
	return `… 还有 ${count} 行`;
}

// ---------------------------------------------------------------------------
// 折叠组摘要 tools/collapse.ts
// ---------------------------------------------------------------------------

/** 各片段之间的连接符。 */
export const COLLAPSE_JOINER = "、";

/** 搜索/读取/列出三类片段；中文无单复数，数量直接入句。编辑/写入见下。 */
export function collapseSearch(count: string, active: boolean): string {
	return active ? `正在搜索 ${count} 个模式` : `搜索了 ${count} 个模式`;
}

export function collapseRead(count: string, active: boolean): string {
	return active ? `正在读取 ${count} 个文件` : `读取了 ${count} 个文件`;
}

export function collapseList(count: string, active: boolean): string {
	return active ? `正在列出 ${count} 个目录` : `列出了 ${count} 个目录`;
}

/** 编辑/写入按文件计数（同路径去重），谓语与单工具折叠行的动词对齐。 */
export function collapseEdit(count: string, active: boolean): string {
	return active ? `正在编辑 ${count} 个文件` : `编辑了 ${count} 个文件`;
}

export function collapseWrite(count: string, active: boolean): string {
	return active ? `正在写入 ${count} 个文件` : `写入了 ${count} 个文件`;
}

/** codemode 脚本按次计数（不计嵌套调用，那些在展开后的脚本成员预览里）。 */
export function collapseCodemode(count: string, active: boolean): string {
	return active ? `正在运行 ${count} 个脚本` : `运行了 ${count} 个脚本`;
}

/** 思考时长折进组行；时钟不是计数，所以不参与加粗。 */
export function collapseThinking(duration: string, active: boolean): string {
	return active ? `正在思考 ${duration}` : `思考了 ${duration}`;
}

/** MCP 查询：单次不报次数，多次才带「N 次」，与英文表同形。 */
export function collapseMcpQuerying(server: string): string {
	return `正在查询 ${server}`;
}

export function collapseMcpQueryingTimes(server: string, count: string): string {
	return `正在查询 ${server} ${count} 次`;
}

export function collapseMcpQueried(server: string): string {
	return `查询了 ${server}`;
}

export function collapseMcpQueriedTimes(server: string, count: string): string {
	return `查询了 ${server} ${count} 次`;
}

export function collapseBashRunning(count: string): string {
	return `正在执行 ${count} 条命令`;
}

export function collapseBashRan(count: string): string {
	return `执行了 ${count} 条命令`;
}

/** 折叠摘要末尾的失败提示；连接逗号一并带进文案，它不参与片段之间的 COLLAPSE_JOINER。 */
export function collapseFailed(count: string): string {
	return `，${count} 条失败`;
}

// ---------------------------------------------------------------------------
// diff tools/diff.ts
// ---------------------------------------------------------------------------

/**
 * 并排 diff 表头两侧的名字。原英文 old/new 各占 3 列且参与 ┊ 对齐预算，
 * 中文只占 2 列，diff.ts 需按实际显示宽度补回差额，否则表头分隔符会左移。
 */
export const DIFF_HEADER_OLD = "旧";
export const DIFF_HEADER_NEW = "新";

/** 一处没改。 */
export const DIFF_NO_CHANGES = "无改动";

/** N 个差异块（hunk）。 */
export function diffHunks(count: number): string {
	return `${count} 个差异块`;
}

/** 统计行：`新增 N 行，删除 M 行`。单边为零时整段省略，由调用方决定。 */
export function diffStatAdded(boldCount: string): string {
	return `新增 ${boldCount} 行`;
}

export function diffStatRemoved(boldCount: string): string {
	return `删除 ${boldCount} 行`;
}

/** 统计行两段之间的分隔。 */
export const DIFF_STAT_JOINER = "，";

/**
 * diff 卡折叠尾部的两档降级串，宽度由宽到窄，挑选逻辑留在 diff.ts。
 * 窄档压成符号形式，保证极窄终端也放得下。
 */
export function diffHintMedium(remainingLines: number, hiddenHunks: number): string {
	const hunkPart = hiddenHunks > 0 ? `，还有 ${hiddenHunks} 个差异块` : "";
	return `…（还有 ${remainingLines} 行${hunkPart}）`;
}

export function diffHintShort(remainingLines: number, hiddenHunks: number): string {
	const hunkPart = hiddenHunks > 0 ? `，+${hiddenHunks} 块` : "";
	return `…（+${remainingLines} 行${hunkPart}）`;
}
