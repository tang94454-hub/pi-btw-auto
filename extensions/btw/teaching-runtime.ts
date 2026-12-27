import * as fs from "node:fs";
import {
	createAgentSession, SessionManager, SettingsManager, createExtensionRuntime,
	TreeSelectorComponent, getMarkdownTheme, ModelRuntime, type ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { Input, Key, Markdown, matchesKey, stripTerminalSequences, truncateToWidth } from "@earendil-works/pi-tui";
import {
	anchorFromProjection, attachAnchor, currentAnchor, emptyThread, recordTurn, teachingReducer,
	canAcceptAnswer, validateTeachingReferences, saveThread, loadThread, listThreads, teachingDir,
	validateAnchorPointer, buildTeachingQuestion, buildTeachingSystemPrompt, anchorChangeNote,
	emptyUsage, newTeachingId, MAX_TEACHING_ANSWER_CHARS, teachingAnswerBody, teachingGenerationTokens, teachingCapacityReason, fitsTeachingStorage, safeTeachingText,
	type TeachingState, type TeachingThread, type TeachingTurn, type TeachingHistory, type TeachingReference,
} from "./teaching.ts";
import { approxTokens, messageText, type ContextProjection, type UsageTotals } from "./core.ts";

type SessionLike = Pick<ExtensionCommandContext["sessionManager"], "getEntries" | "getLeafId">;
type SourceEntry = ReturnType<SessionLike["getEntries"]>[number];

export function projectAtEntry(sm: SessionLike, cwd: string, entryId: string): ContextProjection | null {
	const entries = structuredClone([...sm.getEntries()]);
	const clone = SessionManager.inMemory(cwd, undefined, entries);
	if (validateAnchorPointer(entryId, clone.getEntries() as Array<{ id?: string }>) !== null) return null;
	clone.branch(entryId);
	const byId = new Map((entries as SourceEntry[]).map(e => [e.id, e]));
	const active: SourceEntry[] = [];
	const seen = new Set<string>();
	let leaf = sm.getLeafId();
	while (leaf && !seen.has(leaf)) {
		seen.add(leaf);
		const entry = byId.get(leaf);
		if (!entry) return null;
		active.unshift(entry);
		leaf = entry.parentId;
	}
	const selectedIds = new Set(clone.getBranch().map(e => e.id));
	for (const entry of active) {
		if (entry.type === "context_edit" && entry.targetId && selectedIds.has(entry.targetId)) {
			clone.appendContextEdit(entry.targetId, entry.replacement);
		}
	}
	return clone.buildSessionProjection() as ContextProjection;
}

function safeText(text: string): string {
	return safeTeachingText(stripTerminalSequences(text)).toWellFormed();
}

export function teachingCompletionError(finalStop: string | null, answer: string | null): string | null {
	if (finalStop !== "stop") return finalStop ? `模型未正常完成：${finalStop}` : "未收到模型最终完成事件";
	return answer ? null : "模型完成但未返回正文";
}

type TeacherResult = { answer: string | null; usage: UsageTotals; cancelled: boolean; error: string | null };
export type Teacher = {
	ask: (question: string, onText: (text: string) => void, signal: AbortSignal, history?: TeachingHistory) => Promise<TeacherResult>;
	abort: () => Promise<void>;
	dispose: () => void;
	getActiveToolNames: () => string[];
};

let activeTeacher: Teacher | null = null;
let activeWindow: { close: (reason: string) => Promise<void>; check: () => void } | null = null;

export async function shutdownTeacher(): Promise<void> {
	await activeWindow?.close("主会话已关闭，教学上下文已释放");
	await activeTeacher?.abort();
	activeTeacher?.dispose();
	activeTeacher = null;
}

export function checkTeachingSource(): void { activeWindow?.check(); }

export async function createTeacher(opts: {
	cwd: string; model: ExtensionCommandContext["model"]; thinkingLevel: ExtensionCommandContext["thinkingLevel"];
	contextTokens?: number; timeoutMs?: number;
}): Promise<Teacher> {
	const resourceLoader = {
		getExtensions: () => ({ extensions: [], errors: [], runtime: createExtensionRuntime() }),
		getSkills: () => ({ skills: [], diagnostics: [] }),
		getPrompts: () => ({ prompts: [], diagnostics: [] }),
		getThemes: () => ({ themes: [], diagnostics: [] }),
		getAgentsFiles: () => ({ agentsFiles: [] }),
		getSystemPrompt: () => buildTeachingSystemPrompt(),
		getSystemPromptSource: () => undefined,
		getAppendSystemPrompt: () => [], getAppendSystemPromptSources: () => [],
		extendResources: () => {}, reload: async () => {},
	};
	const modelRuntime = await ModelRuntime.create();
	if (!opts.model) throw new Error("没有可用教学模型");
	const resolved = modelRuntime.getModel(opts.model.provider, opts.model.id) ?? opts.model;
	const contextTokens = Math.min(opts.contextTokens ?? 4000, resolved.contextWindow);

	let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | null = null;
	let pending: Promise<TeacherResult> | null = null;
	let disposed = false;
	let defaultHistory: TeachingHistory = [];
	const teacher: Teacher = {
		getActiveToolNames: () => session?.getActiveToolNames() ?? [],
		abort: async () => { await session?.abort(); if (pending) await pending; },
		dispose: () => {
			if (disposed) return;
			disposed = true;
			session?.dispose();
			defaultHistory = [];
			if (activeTeacher === teacher) activeTeacher = null;
		},
		ask: (question, onText, signal, explicitHistory) => {
			if (pending) return Promise.resolve({ answer: null, usage: emptyUsage(), cancelled: false, error: "上一题尚未停止" });
			const run = async (): Promise<TeacherResult> => {
				const usage = emptyUsage();
				if (disposed || signal.aborted) return { answer: null, usage, cancelled: true, error: null };
				const history = explicitHistory ?? defaultHistory;
				const inputTokens = approxTokens(buildTeachingSystemPrompt() + question + JSON.stringify(history)) + 150;
				if (inputTokens > contextTokens) {
					return { answer: null, usage, cancelled: false, error: "教学历史超过本题上下文预算" };
				}
				const maxTokens = teachingGenerationTokens(inputTokens, resolved);
				if (maxTokens <= 0) return { answer: null, usage, cancelled: false, error: "本题输入已占满模型窗口，没有回答空间" };
				const model = { ...resolved, maxTokens };
				let text = "";
				let finalText: string | null = null;
				let finalStop: string | null = null;
				let error: string | null = null;
				let unsubscribe = () => {};
				let timer: ReturnType<typeof setTimeout> | undefined;
				const onAbort = () => { void session?.abort(); };
				try {
					session?.dispose();
					const manager = SessionManager.inMemory(opts.cwd);
					for (const previous of history) {
						manager.appendMessage({ role: "user", content: previous.question, timestamp: Date.now() });
						manager.appendMessage({ role: "assistant", content: [{ type: "text", text: previous.answer }], stopReason: "stop", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), usage: { ...emptyUsage(), totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
					}
					({ session } = await createAgentSession({
						cwd: opts.cwd, model, thinkingLevel: opts.thinkingLevel, modelRuntime, resourceLoader, tools: [], sessionManager: manager,
						settingsManager: SettingsManager.inMemory({ compaction: { enabled: false }, cacheWarming: "off", retry: { enabled: false, provider: { maxRetries: 0 } } }),
					}));
					if (disposed || signal.aborted) return { answer: null, usage, cancelled: true, error: null };
					if (session.getActiveToolNames().length) throw new Error("教学工具隔离失败");
					unsubscribe = session.subscribe(event => {
						if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta" && !signal.aborted && !disposed) {
							text = safeText(text + event.assistantMessageEvent.delta);
							if (text.length > MAX_TEACHING_ANSWER_CHARS) {
								text = text.slice(0, MAX_TEACHING_ANSWER_CHARS);
								error = "回答超过安全字符容量，已中止；不是正常完成";
								void session?.abort();
							}
							onText(text);
						}
						if (event.type === "message_end" && event.message.role === "assistant") {
							finalStop = event.message.stopReason;
							finalText = safeText(messageText(event.message) ?? "");
							if (finalText.length > MAX_TEACHING_ANSWER_CHARS) { finalText = finalText.slice(0, MAX_TEACHING_ANSWER_CHARS); error = "回答超过安全字符容量，未完整保存"; }
							if (event.message.stopReason === "length") error = "模型返回生成额度截断，回答未完整";
							const u = event.message.usage;
							for (const key of ["input", "output", "cacheRead", "cacheWrite"] as const) if (Number.isFinite(u?.[key])) usage[key] += Math.max(0, u[key]);
							if (Number.isFinite(u?.cost?.total)) usage.cost += Math.max(0, u.cost.total);
							if (event.message.stopReason === "error") error = safeText(event.message.errorMessage ?? "模型请求失败");
						}
					});
					signal.addEventListener("abort", onAbort, { once: true });
					if (signal.aborted) return { answer: null, usage, cancelled: true, error: null };
					timer = setTimeout(() => { error = "教学问题超时"; void session?.abort(); }, opts.timeoutMs ?? 180000);
					await session.prompt(question);
					const cancelled = disposed || signal.aborted;
					const answer = cancelled ? null : finalText || text || null;
					if (!cancelled && !error) error = teachingCompletionError(finalStop, finalText);
					if (!cancelled && !error && answer) defaultHistory = [...history, { question, answer }].slice(-8);
					return { answer, usage, cancelled, error };
				} catch (cause) {
					return { answer: disposed || signal.aborted ? null : finalText || text || null, usage, cancelled: disposed || signal.aborted, error: disposed || signal.aborted ? null : error ?? safeText(cause instanceof Error ? cause.message : String(cause)) };
				} finally {
					clearTimeout(timer);
					unsubscribe();
					signal.removeEventListener("abort", onAbort);
					session?.dispose();
					session = null;
				}
			};
			pending = run();
			return pending.finally(() => { pending = null; });
		},
	};
	activeTeacher = teacher;
	return teacher;
}

export async function selectTeachingEntry(ctx: ExtensionCommandContext, registerClose?: (close: () => void) => void): Promise<string | "resume" | null> {
	const tree = structuredClone(ctx.sessionManager.getTree());
	if (!tree.length) { ctx.ui.notify("会话树为空", "warning"); return null; }
	return ctx.ui.custom<string | "resume" | null>((tui, theme, _kb, done) => {
		registerClose?.(() => done(null));
		const selector = new TreeSelectorComponent(tree, ctx.sessionManager.getLeafId(), process.stdout.rows ?? 24, (entryId: string) => done(entryId), () => done(null));
		selector.focused = true;
		return {
			render: (width: number) => [...selector.render(width), truncateToWidth(theme.fg("dim", "ctrl+r 恢复教学 · esc 取消 · 选择不改变主会话位置"), width)],
			invalidate: () => selector.invalidate(),
			handleInput: (data: string) => { if (matchesKey(data, Key.ctrl("r"))) { done("resume"); return; } selector.handleInput(data); tui.requestRender(); },
		};
	});
}

function formatTurns(thread: TeachingThread): string {
	if (!thread.turns.length) return "(还没有问答。输入问题后回车。不会自动请求模型。)";
	return thread.turns.map(t => {
		const concepts = thread.concepts.filter(c => c.turnId === t.id).map(c => `- ${safeText(c.id)}：${safeText(c.meaning)} · ${c.relation}${c.from ? ` ← ${safeText(c.from)}` : ""}（推断，可在追问中纠正）`).join("\n");
		return `### Q${thread.unresolved.includes(t.id) ? " · 未解决" : t.userUnderstanding === "understood" ? " · 用户已确认理解" : ""}\n${safeText(t.question)}\n\n${safeText(t.answer === null ? (t.status === "cancelled" ? "（已取消）" : "（失败）") : teachingAnswerBody(t, thread.concepts))}${concepts ? `\n\n旧概念记录（自动记录已暂停）\n${concepts}` : ""}${t.references?.some(reference => !reference.verified) ? `\n\n未核验引用：${t.references.filter(reference => !reference.verified).map(reference => safeText(reference.id)).join("、")}` : ""}`;
	}).join("\n\n");
}

function referenceView(thread: TeachingThread): string {
	const turn = thread.turns.at(-1);
	const anchor = thread.anchors.find(anchor => anchor.id === turn?.anchorId);
	return "### 最新回答的引用核对\n锚点保存的可见原文可能比本题预算纳入的摘录更完整。匹配来源位置不代表结论已经核验。\n\n" + (turn?.references?.map(reference => {
		const source = !reference.verified ? "未核验：本题未提供该ID，或引用记录已超限。" : reference.kind === "host" ? "宿主报告的教学窗口规则/本题历史信息，不是项目实现证据。" : anchor?.snapshot.messages.find(message => message.entryId === reference.id)?.text ?? anchor?.snapshot.summaries.find(summary => summary.entryId === reference.id)?.text ?? anchor?.snapshot.evidence.find(evidence => `call:${evidence.callId}` === reference.id)?.text ?? "存档没有可显示原文。";
		return `#### ${safeText(reference.id)}\n${safeText(source)}`;
	}).join("\n\n") || "本轮没有引用记录。旧档可能未记录引用校验结果。");
}

async function showTeachingWindow(
	ctx: ExtensionCommandContext, thread: TeachingThread, stateRef: { state: TeachingState }, teacher: Teacher,
	contextTokens: number, prefill: string, btwRoot: string, switchNote: string | undefined,
	check: () => void, registerClose: (close: () => void) => void,
): Promise<{ action: "close" | "switch" | "resume"; draft: string }> {
	let pending: Promise<void> | null = null;
	const action = await ctx.ui.custom<{ action: "close" | "switch" | "resume"; draft: string }>((tui, theme, _kb, done) => {
		const input = new Input({ prompt: "Q: ", placeholder: "追问（回车发送）" });
		input.focused = true;
		input.value = safeText(prefill);
		input.cursor = input.value.length;
		let offset = 0;
		let follow = true;
		let stream = "";
		let pendingQuestion = "";
		let controller: AbortController | null = null;
		let closed = false;
		let stopping = false;
		let notice = "";
		let unsavedTurn: TeachingTurn | null = null;
		let showReferences = false;
		const render = () => { if (!closed) tui.requestRender(); };
		const close = (next: "close" | "switch" | "resume") => {
			if (closed) return;
			closed = true;
			controller?.abort();
			done({ action: next, draft: safeText(input.value).slice(0, 16000) });
		};
		registerClose(() => close("close"));
		const ask = async (question: string) => {
			check();
			if (closed || stateRef.state.kind !== "ready" || !question.trim()) return;
			const requestId = newTeachingId("rq");
			const generation = stateRef.state.generation;
			stateRef.state = teachingReducer(stateRef.state, { type: "ask", requestId });
			controller = new AbortController();
			const signal = controller.signal;
			showReferences = false;
			pendingQuestion = safeText(question.trim());
			stream = "…";
			notice = "";
			follow = true;
			render();
			let result: TeacherResult = { answer: null, usage: emptyUsage(), cancelled: false, error: null };
			let sources: Array<{ id: string; kind: TeachingReference["kind"] }> = [];
			try {
				const payload = buildTeachingQuestion(pendingQuestion, thread, contextTokens, switchNote, teachingDir(btwRoot));
				sources = payload.sources;
				if (payload.omitted) notice = `本题预算省略 ${payload.omitted} 项记录`;
				result = await teacher.ask(payload.question, text => {
					if (!closed && canAcceptAnswer(stateRef.state, requestId, generation) && !signal.aborted) { stream = text; render(); }
				}, signal, payload.history);
			} catch (error) { result.error = safeText(error instanceof Error ? error.message : String(error)); }
			check();
			if (canAcceptAnswer(stateRef.state, requestId, generation)) {
				const turnId = newTeachingId("tu");
				const references = result.answer ? validateTeachingReferences(result.answer, sources) : [];
				const turn: TeachingTurn = {
					id: turnId, anchorId: currentAnchor(thread)!.id, requestId, generation, question: pendingQuestion,
					answer: result.cancelled ? null : result.error ? `${(result.answer ?? "").slice(0, MAX_TEACHING_ANSWER_CHARS - 1000)}\n\n（未完成：${result.error.slice(0, 500)}）` : result.answer,
					status: result.cancelled ? "cancelled" : result.error || !result.answer ? "error" : "complete", usage: result.usage,
					provenance: [{ kind: "stated", sourceIds: [], text: pendingQuestion }, { kind: "inferred", sourceIds: [], text: "教学解释；工作证据见本轮锚点" }], conceptLinks: [], references,
				};
				const candidate = recordTurn(thread, turn, Date.now());
				if (fitsTeachingStorage(candidate)) Object.assign(thread, candidate);
				else { unsavedTurn = turn; notice = "本题结果未入档，仍保留在窗口；请复制后关闭，已有记录仍可保存"; }
				stateRef.state = teachingReducer(stateRef.state, result.cancelled ? { type: "cancel" } : { type: "answered", requestId });
				const unknown = references.filter(reference => !reference.verified);
				if (unknown.length) notice += `${notice ? "；" : ""}未核验引用：${unknown.map(reference => reference.id).join("、")}`;
			}
			controller = null;
			stopping = false;
			stream = "";
			pendingQuestion = "";
			render();
		};
		input.onSubmit = value => {
			if (pending || unsavedTurn || stateRef.state.kind !== "ready") return;
			const question = safeText(value.trim());
			if (question.length > 16000) { notice = "问题超过字符容量，未截断或发送；请缩短问题"; render(); return; }
			const capacity = teachingCapacityReason(thread, question);
			if (capacity) { notice = capacity; render(); return; }
			pending = ask(value).finally(() => { pending = null; });
			input.value = ""; input.cursor = 0;
		};
		return {
			render: (width: number) => {
				const anchor = currentAnchor(thread);
				const viewport = Math.max(3, Math.min(20, (process.stdout.rows ?? 24) - 10));
				const visibleThread = unsavedTurn ? { ...thread, turns: [...thread.turns, unsavedTurn] } : thread;
				const body = new Markdown(showReferences ? referenceView(visibleThread) : formatTurns(visibleThread) + (pendingQuestion ? `\n\n### Q\n${pendingQuestion}\n\n${stream}` : ""), 0, 0, getMarkdownTheme()).render(width);
				const max = Math.max(0, body.length - viewport);
				offset = follow ? max : Math.max(0, Math.min(offset, max));
				const slice = body.slice(offset, offset + viewport);
				const usage = thread.turns.reduce((sum, t) => sum + t.usage.input + t.usage.output + t.usage.cacheRead + t.usage.cacheWrite, 0);
				const gaps = anchor?.coverage.gaps.length ? ` · 缺口 ${anchor.coverage.gaps.join("; ")}` : "";
				const lines = [theme.fg("accent", `btw 连续教学 · ${anchor?.snapshot.messages.findLast(message => message.entryId === anchor.entryId)?.text.split("\n")[0].slice(0, 32) ?? anchor?.snapshot.evidence.at(-1)?.tool ?? "工作记录"} · ${anchor?.entryId ?? "?"}${gaps}`), stateRef.state.kind === "answering" ? theme.fg("warning", stopping ? "正在停止本题…" : "回答中 · esc 取消本题") : theme.fg("dim", "ctrl+t 换锚点 · ctrl+s 保存 · ctrl+r 恢复 · esc 关闭 · ↑↓/PgUp/PgDn 滚动"), theme.fg("dim", `${notice} · 累计 ${usage} tokens · ctrl+o 核对来源 · ctrl+u 标记未解决/已理解`), ...slice, ...Array(Math.max(0, viewport - slice.length)).fill(""), ...input.render(width)];
				return lines.map(line => truncateToWidth(line, width));
			},
			invalidate: () => input.invalidate(),
			handleInput: data => {
				check();
				if (closed) return;
				if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c"))) {
					if (pending) { stopping = true; controller?.abort(); render(); return; }
					close("close"); return;
				}
				if (matchesKey(data, Key.ctrl("o")) && !pending) { showReferences = !showReferences; follow = false; offset = 0; render(); return; }
				if (matchesKey(data, Key.ctrl("t"))) { close("switch"); return; }
				if (matchesKey(data, Key.ctrl("r"))) { close("resume"); return; }
				if (matchesKey(data, Key.ctrl("u")) && !pending && !unsavedTurn) {
					const last = thread.turns.at(-1);
					if (last) {
						last.userUnderstanding = last.userUnderstanding === "needs-explanation" ? "understood" : "needs-explanation";
						thread.unresolved = thread.unresolved.filter(id => id !== last.id);
						if (last.userUnderstanding === "needs-explanation") thread.unresolved.push(last.id);
						notice = last.userUnderstanding === "understood" ? "用户已确认理解" : "用户标记：仍需解释";
						thread.updatedAt = Date.now(); render();
					}
					return;
				}
				if (matchesKey(data, Key.ctrl("s"))) {
					const saved = saveThread(teachingDir(btwRoot), thread);
					notice = saved.ok ? "教学线程已保存" : saved.reason;
					render(); return;
				}
				if (matchesKey(data, Key.up) || matchesKey(data, Key.pageUp)) { follow = false; offset = Math.max(0, offset - (matchesKey(data, Key.up) ? 1 : 8)); render(); return; }
				if (matchesKey(data, Key.down) || matchesKey(data, Key.pageDown)) { follow = false; offset += matchesKey(data, Key.down) ? 1 : 8; render(); return; }
				if (matchesKey(data, Key.end)) { follow = true; render(); return; }
				if (!pending && stateRef.state.kind === "ready") { input.handleInput(data); render(); }
			},
		};
	});
	await pending;
	return action;
}

export async function runContinuousTeaching(ctx: ExtensionCommandContext, prefill: string, btwRoot: string, configuredTokens: number): Promise<void> {
	if (!ctx.model) { ctx.ui.notify("没有可用模型", "warning"); return; }
	const contextTokens = Math.min(configuredTokens, ctx.model.contextWindow);
	const stateRef = { state: { kind: "selecting", generation: 0 } as TeachingState };
	let thread = emptyThread(Date.now());
	let pending = prefill;
	let switchNote: string | undefined;
	let closeModal: (() => void) | undefined;
	let reason = "";
	const sessionId = ctx.sessionManager.getSessionId();
	const sourceFile = ctx.sessionManager.getSessionFile();
	const hadSourceFile = !!sourceFile && fs.existsSync(sourceFile);
	const teacher = await createTeacher({ cwd: ctx.cwd, model: ctx.model, thinkingLevel: ctx.thinkingLevel, contextTokens });
	const snapshotKey = (snapshot: ReturnType<typeof anchorFromProjection>["snapshot"]) => JSON.stringify([snapshot.messages, snapshot.summaries, snapshot.evidence]);
	const validSources = (candidate: TeachingThread): boolean => candidate.anchors.every(anchor => {
		if (anchor.sessionId !== sessionId || hadSourceFile && !fs.existsSync(sourceFile!)) return false;
		const projection = projectAtEntry(ctx.sessionManager, ctx.cwd, anchor.entryId);
		if (!projection) return false;
		const fresh = anchorFromProjection(projection, sessionId, anchor.entryId, anchor.capturedAt);
		if (snapshotKey(fresh.snapshot) !== snapshotKey(anchor.snapshot)) return false;
		anchor.snapshot = fresh.snapshot;
		anchor.coverage = fresh.coverage;
		return true;
	});
	let monitor: ReturnType<typeof setInterval> | undefined;
	const close = async (message: string) => {
		clearInterval(monitor);
		reason ||= message;
		stateRef.state = teachingReducer(stateRef.state, { type: "invalidate", reason: message });
		closeModal?.();
		await teacher.abort();
		teacher.dispose();
	};
	let lastSourceStamp = "";
	let previousLeaf = ctx.sessionManager.getLeafId();
	const check = () => {
		if (stateRef.state.kind === "closed" || stateRef.state.kind === "invalidated") return;
		const entries = ctx.sessionManager.getEntries();
		const leaf = ctx.sessionManager.getLeafId();
		const sourceExists = !hadSourceFile || fs.existsSync(sourceFile!);
		const stamp = `${leaf}:${entries.length}:${thread.id}:${thread.anchors.length}:${sourceExists}`;
		if (stamp === lastSourceStamp) return;
		lastSourceStamp = stamp;
		if (leaf !== previousLeaf && previousLeaf) {
			const byId = new Map((entries as SourceEntry[]).map(entry => [entry.id, entry]));
			let cursor = leaf;
			const seen = new Set<string>();
			while (cursor && cursor !== previousLeaf && !seen.has(cursor)) { seen.add(cursor); cursor = byId.get(cursor)?.parentId ?? null; }
			if (cursor !== previousLeaf) { void close("主工作分支已切换，请重新选择教学位置"); return; }
		}
		previousLeaf = leaf;
		if (!validSources(thread)) {
			const file = `${teachingDir(btwRoot)}/${thread.id}.json`;
			thread.anchors = []; thread.turns = []; thread.concepts = []; thread.unresolved = []; thread.currentAnchorId = "";
			if (fs.existsSync(file)) {
				const saved = saveThread(teachingDir(btwRoot), thread);
				if (!saved.ok) { reason = `来源已变更，旧存档清理失败：${saved.reason}`; }
			}
			void close(reason || "教学证据已变更或撤销，请重新选择工作位置");
		}
	};
	const owner = { close, check };
	activeWindow = owner;
	monitor = setInterval(() => {
		try { check(); } catch { void close("无法核验教学来源，已停止本次教学"); }
	}, 250);
	const registerClose = (callback: () => void) => { closeModal = callback; };
	const resume = async (): Promise<boolean> => {
		const listed = listThreads(teachingDir(btwRoot));
		if (!listed.length) { ctx.ui.notify("没有已保存的教学线程", "warning"); return false; }
		const selected = await ctx.ui.select("恢复教学线程", listed.map(t => t.id));
		if (stateRef.state.kind === "closed" || stateRef.state.kind === "invalidated") return false;
		if (!selected) return false;
		const loaded = loadThread(teachingDir(btwRoot), selected);
		if (!loaded.ok) { ctx.ui.notify(loaded.reason, "error"); return false; }
		if (loaded.thread.anchors.some(anchor => anchor.sessionId !== sessionId)) {
			ctx.ui.notify("该教学记录属于另一主会话，请先切回源会话；存档未改写", "warning");
			return false;
		}
		if (!loaded.thread.anchors.length || !validSources(loaded.thread)) {
			const cleared = { ...loaded.thread, anchors: [], turns: [], concepts: [], unresolved: [], currentAnchorId: "" };
			const saved = saveThread(teachingDir(btwRoot), cleared);
			ctx.ui.notify(saved.ok ? "存档来源已失效，旧证据已清理；请重新选择" : `旧证据清理失败：${saved.reason}`, "warning");
			return false;
		}
		thread = loaded.thread;
		stateRef.state = { kind: "ready", generation: stateRef.state.generation + 1, threadId: thread.id, anchorId: thread.currentAnchorId };
		switchNote = "Explicitly restored this teaching thread. Continue only its approved history.";
		return true;
	};
	try {
		while (stateRef.state.kind !== "closed" && stateRef.state.kind !== "invalidated") {
			if (stateRef.state.kind === "selecting") {
				const picked = await selectTeachingEntry(ctx, registerClose);
				closeModal = undefined;
				if (stateRef.state.kind === "invalidated") break;
				if (picked === "resume") { await resume(); continue; }
				if (!picked) {
					if (currentAnchor(thread)) {
						stateRef.state = teachingReducer(stateRef.state, { type: "selected", threadId: thread.id, anchorId: thread.currentAnchorId });
						continue;
					}
					break;
				}
				const projection = projectAtEntry(ctx.sessionManager, ctx.cwd, picked);
				if (!projection) { ctx.ui.notify("工作节点不可用，请重新选择", "warning"); continue; }
				const anchor = anchorFromProjection(projection, sessionId, picked, Date.now());
				const previous = currentAnchor(thread);
				switchNote = previous ? anchorChangeNote(previous, anchor) : undefined;
				if (thread.anchors.length >= 128) { ctx.ui.notify("工作锚点达到容量上限", "warning"); break; }
				const candidate = attachAnchor(thread, anchor, Date.now());
				if (fitsTeachingStorage(candidate)) thread = candidate;
				else {
					ctx.ui.notify("新锚点超过存储上限，保留原教学位置", "warning");
					if (!previous) break;
					switchNote = undefined;
				}
				stateRef.state = teachingReducer(stateRef.state, { type: "selected", threadId: thread.id, anchorId: thread.currentAnchorId });
			}
			if (stateRef.state.kind === "ready") {
				check();
				if (stateRef.state.kind === "invalidated") break;
				const action = await showTeachingWindow(ctx, thread, stateRef, teacher, contextTokens, pending, btwRoot, switchNote, check, registerClose);
				closeModal = undefined;
				pending = action.draft;
				switchNote = undefined;
				if (stateRef.state.kind === "invalidated") break;
				if (action.action === "switch") stateRef.state = teachingReducer(stateRef.state, { type: "switch" });
				else if (action.action === "resume") await resume();
				else break;
			}
		}
	} finally {
		clearInterval(monitor);
		stateRef.state = teachingReducer(stateRef.state, { type: "close" });
		await teacher.abort();
		teacher.dispose();
		if (activeWindow === owner) activeWindow = null;
		if (reason) ctx.ui.notify(reason, "warning");
	}
}
