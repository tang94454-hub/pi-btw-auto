import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { CONFIG_DIR_NAME, copyToClipboard, getMarkdownTheme, getSettingsListTheme, ModelSelectorComponent, type ExtensionAPI, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { Key, Markdown, matchesKey, truncateToWidth, stripTerminalSequences, visibleWidth, SettingsList } from "@earendil-works/pi-tui";
import type { SettingItem } from "@earendil-works/pi-tui";
import {
	buildContext, classifyQuestion, extractRefs, parseCache, parseQuestions, buildRefEntries,
	buildSubprocessFlags, mergeAnswerLines, MAX_REFS_INJECT, resolveMode, resolveRefs,
	injectAnswer, sanitizeSettings, settingsForSave, trimPairLogLines, truncateQuestion,
	UNCERTAIN_RE, buildSummaryPrompt, modelThinkingFlags, THINKING_LEVELS,
	createUsageTotals, extractSessionQAPairs, FORK_THREAD_PREFIX, messageText,
	snapshotFromProjection, budgetInput, SUMMARY_PROMPT,
	type UsageTotals, type BtwSettings, type BtwMode, type CacheEntry, type QuestionEntry,
	type RefPickEntry, type ResolvedRef,
} from "./core.ts";
import { runSideProcess, LENGTH_ERROR, shutdownSideProcesses, type StageTiming } from "./runtime.ts";
import { runContinuousTeaching, shutdownTeacher, checkTeachingSource } from "./teaching-runtime.ts";
import type { AutocompleteProvider } from "@earendil-works/pi-tui";

const TIMEOUT_MS = 180_000;
const STORED_ANSWER_CHARS = 1200;
const CHILD_PATH = new URL("./child.ts", import.meta.url).pathname;
const ISOLATION_FLAGS = ["--offline", "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-context-files", "--no-approve", "-e", CHILD_PATH];

function settingsFile(dir: string): string {
	return path.join(dir, "settings.json");
}
function loadSettings(cwd: string): BtwSettings {
	try {
		const raw = JSON.parse(fs.readFileSync(settingsFile(btwDir(cwd)), "utf8")) as Record<string, unknown>;
		return sanitizeSettings(raw);
	} catch {
		return sanitizeSettings(undefined);
	}
}
let inFlight = false;
interface BtwResult {
	n: number;
	question: string;
	answer: string;
	mode: "knowledge" | "investigation";
	uncertain: boolean;
	partial?: boolean; // 调查超限后收尾产出的部分答案
	transcript?: string | null; // 已收集调查结果（超限时非空），供 fork 续查
	ts: number;
}

let activeController: AbortController | null = null;
const EPHEMERAL_SESSION = "ephemeral";
function sessionIdOf(sm: Pick<ExtensionCommandContext["sessionManager"], "getSessionId">): string {
	const id = sm?.getSessionId?.();
	return typeof id === "string" && id.length > 0 ? id : EPHEMERAL_SESSION;
}

function getPiInvocation(args: string[]): { command: string; args: string[] } {
	const currentScript = process.argv[1];
	const isBunVirtualScript = currentScript?.startsWith("/$bunfs/root/");
	if (currentScript && !isBunVirtualScript && fs.existsSync(currentScript)) {
		return { command: process.execPath, args: [currentScript, ...args] };
	}
	const execName = path.basename(process.execPath).toLowerCase();
	const isGenericRuntime = /^(node|bun)(\.exe)?$/.test(execName);
	if (!isGenericRuntime) return { command: process.execPath, args };
	return { command: "pi", args };
}

/** token 数人类可读：>=1000 → 12.3k；<1000 原样 */
function fmtTokens(n: number): string {
	return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(Math.round(n));
}
/** 金额有意义精度：≥$0.01 → 2 位；不足 → 3 位（防 $0.00 失真，避免 4 位小数噪音） */
function fmtCost(cost: number): string {
	return cost >= 0.01 ? `$${cost.toFixed(2)}` : `$${cost.toFixed(3)}`;
}
/** usage 显示串："12.3k tokens · $0.01"（fmtCost 有意义精度）；无 usage（旧数据/零消耗）→ 空串 */
function usageSuffix(u: UsageTotals | undefined): string {
	if (!u || u.input + u.output + u.cacheRead + u.cacheWrite <= 0) return "";
	return `${fmtTokens(u.input + u.output + u.cacheRead + u.cacheWrite)} tokens${u.cost > 0 ? ` · ${fmtCost(u.cost)}` : ""}`;
}

export function btwDir(cwd: string): string {
	return path.join(cwd, CONFIG_DIR_NAME, "btw");
}
function questionsFile(dir: string): string {
	return path.join(dir, "questions.jsonl");
}
function answersFile(dir: string): string {
	return path.join(dir, "answers.jsonl");
}
const migratedDirs = new Set<string>();
const MERGED_RETENTION_MS = 7 * 24 * 3600 * 1000; // .merged 备份保留 7 天
function sweepMergedBackups(dir: string): void {
	let names: string[];
	try {
		names = fs.readdirSync(dir);
	} catch {
		return;
	}
	const cutoff = Date.now() - MERGED_RETENTION_MS;
	for (const name of names) {
		if (!name.startsWith("answers-") || !name.endsWith(".merged")) continue;
		try {
			if (fs.statSync(path.join(dir, name)).mtimeMs < cutoff) {
				fs.rmSync(path.join(dir, name), { force: true });
			}
		} catch {
			/* ignore */
		}
	}
}
function migrateOrphanAnswers(dir: string): void {
	if (migratedDirs.has(dir)) return;
	migratedDirs.add(dir);
	let names: string[];
	try {
		names = fs.readdirSync(dir);
	} catch {
		return;
	}
	const orphans = names.filter((n) => n.startsWith("answers-") && n.endsWith(".jsonl"));
	if (orphans.length === 0) return;
	const aFile = answersFile(dir);
	const merged = mergeAnswerLines(readLines(aFile), orphans.flatMap((name) => readLines(path.join(dir, name))));
	fs.mkdirSync(dir, { recursive: true });
	writeLinesAtomic(aFile, merged);
	for (const name of orphans) {
		try {
			fs.renameSync(path.join(dir, name), path.join(dir, name.replace(/\.jsonl$/, ".merged")));
		} catch {
			/* ignore */
		}
	}
}
function readLines(file: string): string[] {
	try {
		return fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
	} catch {
		return [];
	}
}
// Q-A logs are shared by every pi session in the project: rewrite by rename so a concurrent
// reader sees the old or the new file, never a truncated one.
function writeLinesAtomic(file: string, lines: string[]): void {
	const temp = `${file}.${process.pid}.tmp`;
	fs.writeFileSync(temp, lines.join("\n") + "\n", "utf8");
	fs.renameSync(temp, file);
}
function appendLine(file: string, line: string): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.appendFileSync(file, line + "\n");
}

/** 引用注入安全阀：单次全量解析后按 MAX_REFS_INJECT 截断，返回注入 refs 与省略数（一次算清，两处注入共用）。 */
function capRefs(
	questions: QuestionEntry[],
	answers: CacheEntry[],
	refNs: number[],
): { refs: ResolvedRef[]; dropped: number } {
	const all = resolveRefs(questions, answers, refNs);
	const dropped = Math.max(0, all.length - MAX_REFS_INJECT);
	return dropped > 0 ? { refs: all.slice(-MAX_REFS_INJECT), dropped } : { refs: all, dropped: 0 };
}


async function runSummaryPass(
	question: string, transcript: string, settings: BtwSettings, tmpDir: string, cwd: string,
	deadline: number, signal: AbortSignal, onText: (text: string) => void,
) {
	const promptPath = path.join(tmpDir, "summary.md");
	const systemPath = path.join(tmpDir, "summary-system.md");
	fs.writeFileSync(promptPath, buildSummaryPrompt(question, transcript, settings.contextTokens), "utf8");
	fs.writeFileSync(systemPath, SUMMARY_PROMPT, "utf8");
	return runSideProcess(getPiInvocation([
		"--mode", "json", "--no-session", ...ISOLATION_FLAGS, "--no-tools", "--btw-tool-batches", "0", "--btw-deadline", String(deadline),
		...modelThinkingFlags(settings.investigationModel, settings.investigationThinking),
		"--system-prompt", systemPath, `@${promptPath}`,
	]), cwd, { timeoutMs: Math.min(60000, deadline - Date.now()), signal, streamAnswer: true, onText });
}

/** The /btw Q&A thread as text, for forking into a new session. */
function buildBtwThread(
	result: BtwResult,
	pastAnswers: { n: number; q: string; a: string }[],
	transcript?: string | null,
): string {
	const lines: string[] = [
		`${FORK_THREAD_PREFIX}（隔离上下文，供继续工作参考）:`,
		"",
	];
	const all = [
		...pastAnswers.slice(-5).map((a) => ({ n: a.n, q: a.q, a: a.a })),
		{ n: result.n, q: result.question, a: result.answer },
	];
	for (const e of all) {
		lines.push(`[#${e.n}] Q: ${e.q}`);
		lines.push(`A: ${e.a}`);
		lines.push("");
	}
	if (result.partial && transcript) {
		lines.push("已收集的调查结果（工具轮数超限前的发现）:");
		lines.push("````");
		lines.push(transcript.replace(/```/g, "\\`\\`\\`")); // 4 反引号围栏 + 内部 ``` 转义，防输出破坏块结构
		lines.push("````");
		lines.push("");
	}
	return lines.join("\n");
}

/** Scrollable full-content viewer: ↑↓/PgUp/PgDn/Home/End scroll, c copy, f fork, esc close. */
function showBtwViewer(ctx: ExtensionCommandContext, result: BtwResult): Promise<"fork" | null> {
	return ctx.ui.custom<"fork" | null>((tui, theme, _kb, done) => {
		const md = new Markdown(result.answer, 0, 0, getMarkdownTheme());
		const headerLines = (): string[] => {
			const header: string[] = [
				theme.fg("accent", `btw [#${result.n}]${result.mode === "knowledge" ? " (无工具)" : ""}: ${sanitizeForDisplay(result.question)}`),
			];
			if (result.uncertain) header.push(theme.fg("warning", "(可能不完整)"));
			if (result.partial) header.push(theme.fg("warning", "(部分调查后收尾 — f 进入子代理继续调查)"));
			return header;
		};
		const renderedHeader = (width: number): string[] => headerLines().map((l) => truncateClean(l, Math.max(1, width)));
		const rawContent = (): string[] => [...headerLines(), "", result.answer];

		let offset = 0;
		let viewport = 20;

		return {
			render: (width) => {
				viewport = Math.max(5, Math.min(17, (process.stdout.rows ?? 24) - 10));
				const header = renderedHeader(width);
				const body = md.render(width);
				const max = Math.max(0, body.length - viewport);
				if (offset > max) offset = max;
				if (offset < 0) offset = 0;
				const slice = body.slice(offset, offset + viewport);
				const padded =
					slice.length < viewport ? [...slice, ...Array(viewport - slice.length).fill("")] : slice;
				const footer = theme.fg(
					"dim",
					`↑↓ 滚动 • c 复制 • f fork 子代理 • esc 关闭 — 行 ${offset + 1}-${Math.min(offset + viewport, body.length)}/${body.length}`,
				);
				return [...header, "", ...padded, footer];
			},
			invalidate: () => {},
			handleInput: (data) => {
				const width = process.stdout.columns ?? 80;
				const body = md.render(width);
				const max = Math.max(0, body.length - viewport);
				if (matchesKey(data, Key.up)) offset = Math.max(0, offset - 1);
				else if (matchesKey(data, Key.down)) offset = Math.min(max, offset + 1);
				else if (matchesKey(data, Key.pageUp)) offset = Math.max(0, offset - viewport);
				else if (matchesKey(data, Key.pageDown)) offset = Math.min(max, offset + viewport);
				else if (matchesKey(data, Key.home) || data === "g") offset = 0;
				else if (matchesKey(data, Key.end) || data === "G") offset = max;
				else if (data === "c" || data === "C") {
					// pi's own copier covers wl-copy/xclip/xsel, WSL and OSC 52 for SSH and headless terminals.
					copyToClipboard(rawContent().join("\n")).then(
						() => ctx.ui.notify("已复制到剪贴板", "info"),
						(error) => ctx.ui.notify(`复制失败：${error instanceof Error ? error.message : String(error)}`, "error"),
					);
					return;
				} else if (data === "f" || data === "F") {
					done("fork");
					return;
				} else if (matchesKey(data, Key.escape) || data === "q" || data === "Q") {
					done(null);
					return;
				} else {
					return; // 其他键不重绘
				}
				tui.requestRender();
			},
		};
	});
}

/** Fork the /btw thread into a new session for continued work. */
async function forkToSubagent(
	ctx: ExtensionCommandContext,
	result: BtwResult,
	pastAnswers: { n: number; q: string; a: string }[],
	transcript?: string | null,
): Promise<void> {
	const target = await ctx.ui.input(
		"fork 到子代理：继续方向（将替换当前会话，父会话保留）",
		result.partial
			? "基于已收集的调查结果继续深入调查，补足缺失的信息"
			: "继续深入这个 /btw 问题并给出可执行的下一步",
	);
	if (target === undefined) return; // cancelled

	const parentSession = ctx.sessionManager.getSessionFile(); // capture plain data before replacement
	const thread = buildBtwThread(result, pastAnswers, transcript);
	await ctx.newSession({
		parentSession,
		setup: async (sm) => {
			sm.appendMessage({
				role: "user",
				content: [{ type: "text", text: thread }],
				timestamp: Date.now(),
			});
		},
		withSession: async (ctx2) => {
			ctx2.ui.notify("fork 会话已就绪：完成后 /btw-save 保存问答到 btw 库并归档", "info");
			await ctx2.sendUserMessage(target);
		},
	});
}

/** 当前会话是否为 btw fork 会话：首条 user 消息是 fork 注入的线程上下文（非用户提问）。 */
function isBtwForkSession(ctx: ExtensionCommandContext): boolean {
	const entries = ctx.sessionManager.getEntries?.() ?? [];
	for (const entry of entries) {
		if (entry?.type !== "message" || !entry.message) continue;
		const msg = entry.message;
		if (msg.role === "user") {
			const text = messageText(msg);
			return !!text && text.startsWith(FORK_THREAD_PREFIX);
		}
	}
	return false;
}

/** 保存当前会话的 user/assistant 问答对到 btw 库（按原问题去重）。返回 {added, skipped, reset}，不 notify（由调用方统一报）。 */
function saveSessionQAPairs(ctx: ExtensionCommandContext): { added: number; skipped: number; reset: boolean } {
	const dir = btwDir(ctx.cwd);
	const sessionId = sessionIdOf(ctx.sessionManager);
	const entries = ctx.sessionManager.getEntries?.() ?? [];
	const pairs = extractSessionQAPairs(entries);
	const qFile = questionsFile(dir);
	const ansFile = answersFile(dir);
	let reset = false;
	{
		const rawQ = readLines(qFile);
		const rawA = readLines(ansFile);
		const trimmed = trimPairLogLines(rawQ, rawA, loadSettings(ctx.cwd).pairLimit);
		if (trimmed.qLines.length !== rawQ.length || trimmed.aLines.length !== rawA.length) {
			writeLinesAtomic(qFile, trimmed.qLines);
			writeLinesAtomic(ansFile, trimmed.aLines);
			reset = trimmed.qLines.length === 0 && rawQ.length > 0;
		}
	}
	const existing = new Set<string>([
		...parseQuestions(readLines(qFile)).map((q) => q.q),
		...parseCache(readLines(ansFile)).map((a) => a.q),
	]);
	let n = parseQuestions(readLines(qFile)).reduce((m, q) => Math.max(m, q.n), 0);
	let added = 0;
	for (const pair of pairs) {
		const qKey = truncateQuestion(pair.q);
		if (!qKey || existing.has(qKey)) continue;
		n += 1;
		appendLine(qFile, JSON.stringify({ ts: Date.now(), n, q: qKey, s: sessionId }));
		appendLine(
			ansFile,
			JSON.stringify({
				ts: Date.now(),
				q: qKey,
				a: pair.a.length > STORED_ANSWER_CHARS ? pair.a.slice(0, STORED_ANSWER_CHARS) + "…" : pair.a,
				storedTruncated: pair.a.length > STORED_ANSWER_CHARS,
				n,
				mode: classifyQuestion(qKey),
				uncertain: UNCERTAIN_RE.test(pair.a),
				s: sessionId,
			}),
		);
		existing.add(qKey);
		added += 1;
	}
	return { added, skipped: pairs.length - added, reset };
}

/** 保存后自动归档 fork 会话：切回父会话，并把 fork 会话文件改名为 .archived（移出会话列表，数据保留）。 */
async function archiveForkSession(ctx: ExtensionCommandContext): Promise<void> {
	const sessionFile = ctx.sessionManager.getSessionFile?.() ?? null;
	const { added, skipped, reset } = saveSessionQAPairs(ctx);
	const resetNote = reset ? "Q-A 历史超预算已清空重置。" : "";
	let parent: string | null = null;
	if (sessionFile && fs.existsSync(sessionFile)) {
		try {
			const header = JSON.parse(readLines(sessionFile)[0] ?? "{}");
			if (typeof header?.parentSession === "string") parent = header.parentSession;
		} catch {
			/* 头损坏 → 不归档 */
		}
	}
	if (!parent || !fs.existsSync(parent) || !sessionFile) {
		ctx.ui.notify(
			`${resetNote}${added > 0
				? `已保存 ${added} 条问答（去重跳过 ${skipped}），但未找到父会话，未归档`
				: "会话问答均已存在，但未找到父会话，未归档"}`,
			"warning",
		);
		return;
	}
	const archivedPath = `${sessionFile}.archived`;
	await ctx.switchSession(parent, {
		withSession: async (ctx2) => {
			try {
				fs.renameSync(sessionFile, archivedPath);
				ctx2.ui.notify(
					`${resetNote}${added > 0
						? `已保存 ${added} 条问答（去重跳过 ${skipped}），fork 会话已归档`
						: `问答均已存在（去重跳过 ${skipped}），fork 会话已归档`}`,
					added > 0 ? "info" : "warning",
				);
			} catch {
				ctx2.ui.notify(
					`${resetNote}${added > 0
						? `已保存 ${added} 条问答，但归档失败（文件被占用）`
						: "归档失败（文件被占用）"}`,
					"warning",
				);
			}
		},
	});
}

/** T5/T6: 引用选择器 —— 全量 Q-A（buildRefEntries 无上限，按 n 倒序），可搜索过滤，键盘选择返回 n。
	*  每行：问题 + 答案首行摘要 + 本会话/日期标记；viewport 为滚动窗口。esc 取消返回 null。 */
const sanitizeForDisplay = (s: string): string => stripTerminalSequences(s).replace(/[\r\n]+/g, " ");
const truncateClean = (s: string, w: number): string => truncateToWidth(s, w).replace(/\x1b\[0m/g, "");

function showBtwPicker(ctx: ExtensionCommandContext, entries: RefPickEntry[], sessionId: string): Promise<number | null> {
	return ctx.ui.custom<number | null>((tui, theme, _kb, done) => {
		const fmtDate = (ts: number | undefined): string => {
			if (!ts) return "历史";
			const d = new Date(ts);
			const now = new Date();
			if (d.toDateString() === now.toDateString()) return d.toTimeString().slice(0, 5);
			return `${d.getMonth() + 1}-${d.getDate()}`;
		};
		let query = "";
		let cursor = 0;

		const filtered = (): RefPickEntry[] => {
			const q = query.trim().toLowerCase();
			if (!q) return entries;
			if (/^\d+$/.test(q)) return entries.filter((e) => e.n.toString().includes(q));
			return entries.filter((e) => `${e.q} ${e.a ?? ""}`.toLowerCase().includes(q));
		};

		return {
			render: (width) => {
				const viewport = Math.max(4, Math.min(9, (process.stdout.rows ?? 24) - 10));
				const list = filtered();
				if (cursor > list.length - 1) cursor = Math.max(0, list.length - 1);
				const lines: string[] = [
					theme.fg("accent", theme.bold("btw 引用选择")) +
						theme.fg("dim", " — 输入过滤 · ↑↓ 选择 · 回车引用 · esc 取消"),
					theme.fg("dim", truncateClean(`搜索: ${query}${list.length === 0 ? "（无匹配）" : `（${list.length} 条）`}`, Math.max(10, width - 1))) +
						(() => {
							const u = entries
								.filter((e) => e.s === sessionId && e.usage)
								.reduce((acc, e) => {
									acc.input += e.usage!.input;
									acc.output += e.usage!.output;
									acc.cacheRead += e.usage!.cacheRead;
									acc.cacheWrite += e.usage!.cacheWrite;
									acc.cost += e.usage!.cost;
									return acc;
								}, createUsageTotals());
							const sum = u.input + u.output + u.cacheRead + u.cacheWrite;
							return sum > 0 ? `  ${theme.fg("muted", `Σ ${fmtTokens(sum)} tokens${u.cost > 0 ? ` · ${fmtCost(u.cost)}` : ""}`)}` : "";
						})(),
				];
				list.slice(cursor, cursor + viewport).forEach((e, i) => {
					const idx = cursor + i;
					const badge = (e.partial ? "部分 " : "") + (e.s === sessionId ? "本会话" : fmtDate(e.ts));
					const usage = usageSuffix(e.usage);
					const meta = usage ? `${usage} · ${badge}` : badge;
					const metaW = visibleWidth(meta); // CJK 宽 2：勿用 .length
					const head = `${idx === cursor ? "› " : "  "}[#${e.n}] ${sanitizeForDisplay(e.q)}`;
					const headW = Math.max(10, width - metaW - 3);
					const headTrunc = truncateClean(head, headW);
					const usageTxt = usage ? `${theme.fg("muted", usage)} · ` : "";
					const badgeStyled =
						e.s === sessionId ? `  ${usageTxt}${theme.fg("accent", badge)}` : theme.fg("dim", `  ${usageTxt}${badge}`);
					lines.push((idx === cursor ? theme.fg("accent", headTrunc) : headTrunc) + badgeStyled);
					const first = e.a ?? (e.reason ? `无答案：${e.reason}` : "无答案");
					lines.push(theme.fg("dim", truncateClean(`    ${sanitizeForDisplay(first)}`, Math.max(10, width - 1))));
				});
				if (list.length === 0) lines.push(theme.fg("dim", "  无匹配条目"));
				return lines;
			},
			invalidate: () => {},
			handleInput: (data) => {
				if (matchesKey(data, Key.escape)) {
					done(null);
					return;
				}
				if (matchesKey(data, Key.enter)) {
					const list = filtered();
					if (list[cursor]) done(list[cursor].n);
					return;
				}
				if (matchesKey(data, Key.up)) cursor = Math.max(0, cursor - 1);
				else if (matchesKey(data, Key.down)) cursor = Math.min(filtered().length - 1, cursor + 1);
				else if (matchesKey(data, Key.backspace)) {
					query = query.slice(0, -1);
					cursor = 0;
				} else if (typeof data === "string" && data.length === 1 && !data.startsWith("\x1b")) {
					query += data;
					cursor = 0;
				} else {
					return;
				}
				tui.requestRender();
			},
		};
	});
}

/** 编辑器内 # 自动补全（对齐 @ 文件补全交互）：输入 # 弹最近 Q-A 列表，选择补全 #N。
	*  包裹当前 provider：非 # 前缀委托给内置（@ 文件补全等不受影响）。 */
function makeBtwRefAutocomplete(current: AutocompleteProvider, getCwd: () => string): AutocompleteProvider {
	return {
		triggerCharacters: ["#", ...(current.triggerCharacters ?? [])],
		async getSuggestions(lines, cursorLine, cursorCol, options) {
			const line = lines[cursorLine] ?? "";
			const m = /(^|\s)(#([^\s#]*))$/.exec(line.slice(0, cursorCol));
			if (!m) return (await current.getSuggestions(lines, cursorLine, cursorCol, options)) ?? null;
			const prefix = m[2];
			const query = m[3].toLowerCase();
			const dir = btwDir(getCwd());
			const entries = buildRefEntries(
				parseQuestions(readLines(questionsFile(dir))),
				parseCache(readLines(answersFile(dir))),
			);
			const isNum = /^\d+$/.test(query);
			const items = entries
				.filter((e) => {
					if (!query) return true;
					if (isNum) return e.n.toString().includes(query);
					return `${e.q} ${e.a ?? ""}`.toLowerCase().includes(query);
				})
				.map((e) => ({
					value: `#${e.n}`,
					label: `#${e.n} ${sanitizeForDisplay(e.q)}`,
					description: sanitizeForDisplay(e.a ?? (e.reason ? `无答案：${e.reason}` : "无答案")),
				}));
			return items.length > 0 ? { items, prefix } : null;
		},
		applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
			if (prefix.startsWith("#")) {
				const currentLine = lines[cursorLine] ?? "";
				const beforePrefix = currentLine.slice(0, cursorCol - prefix.length);
				const afterCursor = currentLine.slice(cursorCol);
				const newLines = [...lines];
				newLines[cursorLine] = `${beforePrefix}${item.value}${afterCursor}`;
				return { lines: newLines, cursorLine, cursorCol: beforePrefix.length + item.value.length };
			}
			return current.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
		},
		shouldTriggerFileCompletion(lines, cursorLine, cursorCol) {
			return current.shouldTriggerFileCompletion?.(lines, cursorLine, cursorCol) ?? false;
		},
	};
}

export default function (pi: ExtensionAPI) {
	pi.on("session_shutdown", async () => { activeController?.abort(); shutdownSideProcesses(); await shutdownTeacher(); });
	pi.on("turn_end", checkTeachingSource);
	pi.on("agent_settled", checkTeachingSource);
	let btwRefCwd = process.cwd();
	let btwRefRegistered = false;
	pi.on("session_start", (_event, ctx) => {
		btwRefCwd = ctx.cwd;
		if (btwRefRegistered) return;
		btwRefRegistered = true;
		ctx.ui.addAutocompleteProvider?.((current) => makeBtwRefAutocomplete(current, () => btwRefCwd));
	});
	pi.on("before_agent_start", (event, ctx) => {
		if (ctx.mode !== "tui") return; // #2：跳过子进程（/btw 与 recap 维护进程都是 --mode json）
		const refNs = extractRefs(event?.prompt ?? "");
		if (refNs.length === 0) return;
		if (
			event.systemPrompt.includes('<context name="btw-refs">') ||
			event.systemPrompt.includes('<context name="referenced-btw">')
		) {
			return;
		}
		const qs = parseQuestions(readLines(questionsFile(btwDir(ctx.cwd))));
		const as = parseCache(readLines(answersFile(btwDir(ctx.cwd))));
		const { refs, dropped } = capRefs(qs, as, refNs);
		if (dropped > 0) ctx.ui.notify(`引用过多：按安全阀仅注入最近 ${refs.length} 条（省略 ${dropped} 条）`, "warning");
		if (refs.length === 0) return;
		const block =
			`<context name="btw-refs">\n主会话引用的 /btw 历史记录（#N 解析，只读参考）:\n` +
			refs
				.map((r) => `#${r.n} 来源历史，时间 ${r.ts ?? "未知"}${r.partial ? "，部分记录" : ""}: ${r.q}${r.a ? `\n  答案: ${injectAnswer(r.a)}` : ""}`) // #6：复用 injectAnswer 的 800 截断
				.join("\n") +
			"\n</context>";
		return { systemPrompt: event.systemPrompt + "\n\n" + block };
	});

	pi.registerCommand("btw", {
		description: "Ask a side question — mode=knowledge|investigation|auto|continuous（参数透传）；末尾 # 引用历史",
		getArgumentCompletions: (argumentPrefix) =>
			[
				{ value: "mode=knowledge", label: "mode=knowledge", description: "无工具只读（最便宜）" },
				{ value: "mode=investigation", label: "mode=investigation", description: "工具调查（读查）" },
				{ value: "mode=auto", label: "mode=auto", description: "启发式分类（默认）" },
				{ value: "mode=continuous", label: "mode=continuous", description: "原生树选择后独立连续教学" },
			].filter((m) => m.value.startsWith(argumentPrefix)),
		handler: async (args, ctx) => {
			if (ctx.mode !== "tui") { ctx.ui.notify("btw 仅 TUI 可用", "warning"); return; }
			let question = args?.trim() ?? "";
			let override: "auto" | BtwMode | "continuous" = "auto";
			const m = question.match(/^mode=(knowledge|investigation|auto|continuous)(?:\s+(.*))?$/s);
			if (m) {
				override = m[1] as "auto" | BtwMode | "continuous";
				question = (m[2] ?? "").trim();
			}
			if (override === "continuous") {
				if (inFlight) { ctx.ui.notify("/btw 已有问题在运行，请等它完成", "warning"); return; }
				inFlight = true;
				try {
					const settings = loadSettings(ctx.cwd);
					await runContinuousTeaching(ctx, question, btwDir(ctx.cwd), settings.contextTokens);
				} finally {
					inFlight = false;
				}
				return;
			}
			if (!question) {
				ctx.ui.notify("Usage: /btw [mode=knowledge|investigation|auto|continuous] <question>（末尾 # 弹出引用选择器）", "warning");
				return;
			}
			if (inFlight) {
				ctx.ui.notify("/btw 已有问题在运行，请等它完成", "warning");
				return;
			}
			inFlight = true;
			let tmpDir: string | null = null;
			let sessionReplaced = false; // fork 替换会话后禁止再碰旧 ctx
			let usage: UsageTotals | null = null;
			const controller = new AbortController();
			activeController = controller;
			let removeCancel = () => {};
			let knowledge = false;
			try {
				const dir = btwDir(ctx.cwd);
				sweepMergedBackups(dir); // 过期 .merged 清理：每次调用独立执行（与一次性迁移解耦）
				migrateOrphanAnswers(dir); // T3-A 迁移缺口：旧 per-session 答案并入 answers.jsonl
				const settings = loadSettings(ctx.cwd);
				if (settings.knowledgeModel === "default" && ctx.model) settings.knowledgeModel = `${ctx.model.provider}/${ctx.model.id}`;
				if (settings.investigationModel === "default" && ctx.model) settings.investigationModel = `${ctx.model.provider}/${ctx.model.id}`;
				if (settings.knowledgeThinking === "default") settings.knowledgeThinking = ctx.thinkingLevel ?? "off";
				if (settings.investigationThinking === "default") settings.investigationThinking = ctx.thinkingLevel ?? "off";
				const qFile = questionsFile(dir);
				const ansFile = answersFile(dir);
				const sessionId = sessionIdOf(ctx.sessionManager);
				{
					const rawQ = readLines(qFile);
					const rawA = readLines(ansFile);
					const trimmed = trimPairLogLines(rawQ, rawA, settings.pairLimit);
					if (trimmed.qLines.length !== rawQ.length || trimmed.aLines.length !== rawA.length) {
						writeLinesAtomic(qFile, trimmed.qLines);
						writeLinesAtomic(ansFile, trimmed.aLines);
						if (trimmed.qLines.length === 0 && rawQ.length > 0) {
							ctx.ui.notify(`Q-A 历史已满（${settings.pairLimit} 对），已清空并重置序号`, "info");
						}
					}
				}
				const allAnswers = parseCache(readLines(ansFile));
				if (/[#＃]\s*$/.test(question)) {
					const pickEntries = buildRefEntries(parseQuestions(readLines(qFile)), allAnswers);
					const picked = await showBtwPicker(ctx, pickEntries, sessionId);
					question = question.replace(/[#＃]\s*$/, "").trimEnd();
					if (picked !== null) question = question ? `${question} #${picked}` : `#${picked}`;
					if (!question) {
						ctx.ui.notify("Usage: /btw <question>（末尾 # 弹出引用选择器）", "warning");
						return;
					}
				}
				// Only after the picker: this listener consumes Esc, which the picker needs to close.
				removeCancel = ctx.ui.onTerminalInput(data => {
					if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c"))) { controller.abort(); return { consume: true }; }
				});
				const qLines = readLines(qFile);
				const allQuestions = parseQuestions(qLines);
				const n = allQuestions.reduce((m, q) => Math.max(m, q.n), 0) + 1;
				const questionKey = truncateQuestion(question);

				const { refs, dropped } = capRefs(allQuestions, allAnswers, extractRefs(question));
				if (dropped > 0) ctx.ui.notify(`引用过多，省略 ${dropped} 条`, "warning");
				const pastAnswers = refs.filter((r): r is ResolvedRef & { a: string } => typeof r.a === "string");
				appendLine(qFile, JSON.stringify({ ts: Date.now(), n, q: questionKey, s: sessionId }));

				const mode = resolveMode(override, settings.defaultMode, question);
				knowledge = mode === "knowledge";
				const sm = ctx.sessionManager;
				const projection = typeof sm.buildSessionProjection === "function" ? sm.buildSessionProjection() : null;
				const snapshot = snapshotFromProjection(projection, sessionId, sm.getLeafId(), Date.now());
				const input = budgetInput(question, snapshot, refs, settings.contextTokens);
				if (snapshot.missing) ctx.ui.notify(snapshot.missing, "warning");
				tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-btw-"));
				const questionPath = path.join(tmpDir, "question.md");
				const ctxFile = path.join(tmpDir, "context.md");
				await Promise.all([
					fs.promises.writeFile(questionPath, input.question, "utf8"),
					fs.promises.writeFile(ctxFile, buildContext(mode, input), "utf8"),
				]);
				const startedAt = Date.now();
				const deadline = startedAt + TIMEOUT_MS;
				let lastRender = 0;
				const showText = (text: string) => {
					if (Date.now() - lastRender < 80) return;
					lastRender = Date.now();
					ctx.ui.setWidget("btw-stream", [`btw [#${n}] 正文 · esc 取消`, ...stripTerminalSequences(text).split("\n").slice(-12)]);
				};
				ctx.ui.setStatus("btw", knowledge ? "旁路回答中 · esc 取消" : "只读调查中 · esc 取消");
				const side = await runSideProcess(getPiInvocation([
					"--mode", "json", "--no-session", ...ISOLATION_FLAGS,
					...buildSubprocessFlags(mode, settings),
					"--btw-tool-batches", knowledge ? "0" : String(settings.maxToolTurns), "--btw-deadline", String(deadline),
					"--system-prompt", ctxFile, `@${questionPath}`,
				]), ctx.cwd, {
					timeoutMs: knowledge ? TIMEOUT_MS : TIMEOUT_MS - 60000,
					signal: controller.signal, streamAnswer: knowledge,
					captureTranscript: !knowledge, onText: showText,
					onTool: tool => ctx.ui.setStatus("btw", `只读调查 · ${tool} · esc 取消`),
					onUsage: u => ctx.ui.setStatus("btw", `旁路消耗 ${fmtTokens(u.input + u.output + u.cacheRead + u.cacheWrite)} tokens`),
				});
				const { timedOut, spawnError, stderrTail, turnLimited, transcript } = side;
				usage = side.usage;
				let answer = side.answer;
				let partial = false;
				let summaryTiming: StageTiming | null = null;
				if ((turnLimited || timedOut) && !controller.signal.aborted && transcript && Date.now() < deadline) {
					ctx.ui.setStatus("btw", "无工具收尾中 · esc 取消");
					const summary = await runSummaryPass(input.question, transcript, settings, tmpDir, ctx.cwd, deadline, controller.signal, showText);
					answer = summary.answer;
					partial = !!answer;
					summaryTiming = summary.timing;
					for (const key of ["input", "output", "cacheRead", "cacheWrite", "cost"] as const) usage[key] += summary.usage[key];
				}
				const diagnostics = {
					stages: { side: side.timing, summary: summaryTiming }, totalMs: Date.now() - startedAt,
					terminal: controller.signal.aborted ? "cancel" : turnLimited ? "cap" : timedOut ? "timeout" : spawnError ? "error" : "complete",
					batches: side.batches, usage, inputEstimate: input.estimatedTokens,
					snapshot: input.snapshot.provenance, truncation: input.snapshot.truncation,
				};
				ctx.ui.setWidget("btw-stream", undefined);
				removeCancel();
				const uncertain = !!answer && UNCERTAIN_RE.test(answer);

				if (answer) {
					const line = JSON.stringify({
						ts: Date.now(),
						q: questionKey,
						a: answer.length > STORED_ANSWER_CHARS ? answer.slice(0, STORED_ANSWER_CHARS) + "…" : answer,
						n,
						mode,
						uncertain,
						...(partial ? { partial: true } : {}),
						s: sessionId,
						usage, diagnostics,
						storedTruncated: answer.length > STORED_ANSWER_CHARS,
					});
					appendLine(ansFile, line);
				} else if (questionKey) {
					const reason = controller.signal.aborted ? "取消" : turnLimited
							? "轮数上限"
							: timedOut
								? "超时"
								: spawnError === LENGTH_ERROR
									? "额度截断"
									: spawnError
									? "启动失败"
									: "无输出";
					appendLine(
						ansFile,
						JSON.stringify({
							ts: Date.now(),
							q: questionKey,
							a: null,
							reason,
							n,
							mode,
							uncertain: false,
							usage, diagnostics,
							s: sessionId,
						}),
					);
				}

				let lines: string[];
				if (answer) {
					lines = answer.split("\n");
				} else if (controller.signal.aborted) {
					lines = ["（已取消）"];
				} else if (turnLimited) {
					lines = [`(stopped after ${settings.maxToolTurns} tool turns — 答案可能需要更多调查)`];
				} else if (timedOut) {
					lines = ["(timed out after 120s investigation + bounded summary)"];
				} else if (spawnError === LENGTH_ERROR) {
					lines = ["(额度截断：模型输出达到 maxTokens 上限。可在 /btw-settings 换模型，或调高 models.json 中该模型的 maxTokens)"];
				} else if (spawnError) {
					lines = [`(spawn error: ${spawnError})`, ...(stderrTail ? [stderrTail.slice(-300)] : [])];
				} else if (stderrTail) {
					lines = ["(no answer)", ...stderrTail.slice(-300).split("\n")];
				} else {
					lines = ["(no answer)"];
				}
				if (answer) {
					const result: BtwResult = {
						n,
						question,
						answer,
						mode,
						uncertain,
						partial: partial || undefined,
						transcript,
						ts: Date.now(),
					};
					const action = await showBtwViewer(ctx, result);
					if (action === "fork") {
						sessionReplaced = true;
						await forkToSubagent(ctx, result, pastAnswers, transcript);
						return;
					}
				} else {
					ctx.ui.setWidget("btw", [`btw [#${n}]${knowledge ? " (无工具)" : ""}: ${question}`, "", ...lines.slice(0, 10)]);
				}
			} catch (err) {
				ctx.ui.setWidget("btw", [`btw: ${question}`, "", `error: ${(err as Error).message}`]);
			} finally {
				removeCancel();
				activeController = null;
				if (!sessionReplaced) ctx.ui.setWidget("btw-stream", undefined);
				if (tmpDir) await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
				const spent = usage ? usage.input + usage.output + usage.cacheRead + usage.cacheWrite : 0;
				if (!sessionReplaced && knowledge && spent > 0 && usage) {
					ctx.ui.notify(
						`本次 side question 消耗 ${fmtTokens(spent)} tokens${usage.cost > 0 ? ` · ${fmtCost(usage.cost)}` : ""}`,
						"info",
					);
				}
				if (!sessionReplaced) ctx.ui.setStatus("btw", undefined);
				inFlight = false;
			}
		},
	});

	pi.registerCommand("btw-settings", {
		description: "查看/修改 btw 配置",
		handler: async (_args, ctx) => {
			if (ctx.mode !== "tui") { ctx.ui.notify("配置界面仅 TUI 可用", "warning"); return; }
			const file = settingsFile(btwDir(ctx.cwd));
			const settings = loadSettings(ctx.cwd);
			const save = (): boolean => {
				let raw: Record<string, unknown> = {};
				try {
					const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
					if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("配置必须是 JSON 对象");
					raw = parsed as Record<string, unknown>;
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
						ctx.ui.notify(`配置未保存：${error instanceof Error ? error.message : String(error)}`, "error");
						return false;
					}
				}
				fs.mkdirSync(path.dirname(file), { recursive: true });
				fs.writeFileSync(file, JSON.stringify(settingsForSave(raw, settings), null, 2) + "\n", "utf8");
				return true;
			};
			if (!save()) return;
			await ctx.ui.custom((tui, theme, _kb, done) => {
				let advanced = false;
				let list: SettingsList;
				let selector: ModelSelectorComponent | undefined;
				let focused = false;
				// Pi's native picker takes ModelRuntime; extensions expose the public ModelRegistry facade.
				type PickerRuntime = ConstructorParameters<typeof ModelSelectorComponent>[2];
				const runtime: Pick<PickerRuntime, "getAvailableSnapshot" | "getModel" | "getError" | "refresh"> = {
					getAvailableSnapshot: () => ctx.modelRegistry.getAvailable(),
					getModel: (provider, id) => ctx.modelRegistry.find(provider, id),
					getError: () => ctx.modelRegistry.getError(),
					refresh: options => ctx.modelRegistry.refresh(options),
				};
				const modelSubmenu: NonNullable<SettingItem["submenu"]> = (value, close) => {
					const current = value === "default" ? ctx.model : ctx.modelRegistry.getAll().find(m => `${m.provider}/${m.id}` === value);
					const finish = (selected?: string) => { selector = undefined; close(selected); tui.requestRender(); };
					const picker = new ModelSelectorComponent(tui, current, runtime as PickerRuntime, [],
						model => finish(`${model.provider}/${model.id}`), () => finish());
					selector = picker;
					picker.focused = focused;
					return {
						render: width => [truncateToWidth(theme.fg("dim", "输入搜索 · ↑↓ 选择 · 回车保存 · Esc 返回 · Ctrl+R 跟随主会话模型"), width), ...picker.render(width)],
						invalidate: () => picker.invalidate(),
						handleInput: data => {
							if (matchesKey(data, Key.ctrl("r"))) { picker.dispose(); finish("default"); }
							else picker.handleInput(data);
						},
					};
				};
				const rebuild = () => {
					const items: SettingItem[] = [
						{ id: "defaultMode", label: "默认模式", currentValue: settings.defaultMode, values: ["auto", "knowledge", "investigation"] },
						{ id: "advanced", label: "高级配置", currentValue: advanced ? "展开" : "折叠", values: ["折叠", "展开"] },
					];
					if (advanced) items.push(
						{ id: "maxToolTurns", label: "调查批次上限", currentValue: String(settings.maxToolTurns), values: ["1", "3", "5", "10", "20"] },
						{ id: "contextTokens", label: "上下文总预算（估算）", currentValue: String(settings.contextTokens), values: ["2000", "4000", "8000"] },
						{ id: "pairLimit", label: "Q-A 对预算（超限全清）", currentValue: String(settings.pairLimit), values: ["200", "300", "500", "1000"] },
						{ id: "knowledgeModel", label: "知识题模型", currentValue: settings.knowledgeModel, submenu: modelSubmenu },
						{ id: "knowledgeThinking", label: "知识题思考", currentValue: settings.knowledgeThinking, values: [...THINKING_LEVELS] },
						{ id: "investigationModel", label: "调查题模型", currentValue: settings.investigationModel, submenu: modelSubmenu },
						{ id: "investigationThinking", label: "调查题思考", currentValue: settings.investigationThinking, values: [...THINKING_LEVELS] },
					);
					list = new SettingsList(items, 9, getSettingsListTheme(), (id, value) => {
						if (id === "advanced") { advanced = value === "展开"; rebuild(); }
						else {
							const parsed = ["maxToolTurns", "contextTokens", "pairLimit"].includes(id) ? Number(value) : value;
							const previous = { ...settings };
							Object.assign(settings, sanitizeSettings({ ...settings, [id]: parsed }));
							if (!save()) { Object.assign(settings, previous); list.updateValue(id, String(previous[id as keyof BtwSettings])); return; }
							list.updateValue(id, value);
						}
						tui.requestRender();
					}, () => done(undefined));
				};
				rebuild();
				return {
					get focused() { return focused; },
					set focused(value: boolean) { focused = value; if (selector) selector.focused = value; },
					render: width => [truncateToWidth(theme.fg("accent", "btw 配置 · 回车/空格改值 · 模型支持搜索 · esc 关闭"), width), ...list.render(width)],
					invalidate: () => list.invalidate(),
					dispose: () => selector?.dispose(),
					handleInput: data => { list.handleInput(data); tui.requestRender(); },
				};
			});
		},
	});

	pi.registerCommand("btw-view", {
		description: "浏览历史 /btw 问答：搜索选择后打开完整查看器（滚动/复制/fork）",
		handler: async (_args, ctx) => {
			if (ctx.mode !== "tui") {
				ctx.ui.notify("查看器仅 TUI 模式可用", "warning");
				return;
			}
			const dir = btwDir(ctx.cwd);
			sweepMergedBackups(dir);
			migrateOrphanAnswers(dir);
			const sessionId = sessionIdOf(ctx.sessionManager);
			const allAnswers = parseCache(readLines(answersFile(dir)));
			const entries = buildRefEntries(parseQuestions(readLines(questionsFile(dir))), allAnswers);
			if (entries.length === 0) {
				ctx.ui.notify("还没有 /btw 记录", "warning");
				return;
			}
			const picked = await showBtwPicker(ctx, entries, sessionId);
			if (picked === null) return;
			const entry = entries.find((e) => e.n === picked);
			if (!entry) return;
			const full = allAnswers.find((a) => a.n === picked);
			const result: BtwResult = {
				n: entry.n,
				question: entry.q,
				answer: full?.a ?? (entry.reason ? `（无答案：${entry.reason}）` : "（无答案）"),
				mode: full?.mode ?? "knowledge",
				uncertain: full?.uncertain ?? false,
				partial: full?.partial || undefined, // 历史浏览也标部分答案（viewer banner + fork 提示）
				ts: full?.ts ?? Date.now(),
			};
			const pastAnswers: { n: number; q: string; a: string }[] = [];
			const action = await showBtwViewer(ctx, result);
			if (action === "fork") {
				await forkToSubagent(ctx, result, pastAnswers);
			}
		},
	});
	pi.registerCommand("btw-save", {
		description: "把当前（fork）会话的 user/assistant 问答保存进 btw 库（按原问题去重），并归档该会话（切回父会话）",
		handler: async (_args, ctx) => {
			if (!isBtwForkSession(ctx)) {
				ctx.ui.notify("btw-save: 仅 fork 会话可归档（/btw 查看器按 f 进入）", "warning");
				return;
			}
			await archiveForkSession(ctx);
		},
	});

}
