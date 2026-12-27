import assert from "node:assert/strict";
import {
	sanitizeSettings, settingsForSave, resolveMode, classifyQuestion, budgetInput, buildContext,
	snapshotFromProjection, investigationReducer, toolAdmitted, approxTokens, trimTextToTokens,
	parseQuestions, parseCache, resolveRefs, buildRefEntries, extractRefs, trimPairLogLines,
	mergeAnswerLines, extractSessionQAPairs, buildSubprocessFlags, truncateQuestion, injectAnswer,
	messageText, modelThinkingFlags, buildSummaryPrompt, FORK_THREAD_PREFIX, UNCERTAIN_RE, type ContextProjection,
	SUMMARY_PROMPT, type InvestigationState,
} from "../extensions/btw/core.ts";

const legacy = sanitizeSettings({ historyCount: 10, historyInject: "both", pairLimit: 500 });
assert.equal(legacy.pairLimit, 500);
assert.equal("historyCount" in legacy, false);
assert.deepEqual(settingsForSave({ customOption: 42, historyCount: 10 }, legacy), { customOption: 42, ...legacy });
assert.equal(resolveMode("knowledge", "investigation", "当前 btw 代码"), "knowledge");
assert.equal(resolveMode("auto", "knowledge", "检查目录"), "knowledge");
assert.equal(classifyQuestion("上面这段话是什么意思"), "knowledge");
assert.equal(classifyQuestion("检查当前目录"), "investigation");
assert.equal(approxTokens("中文abcd"), 5);
assert.equal(trimTextToTokens("中文中文", 4), "中…");
const projection: ContextProjection = { entries: [
	{ sourceEntry: { id: "system", timestamp: "t0" }, messages: [{ role: "system", content: "SECRET_SYSTEM" }] },
	{ sourceEntry: { id: "compact", timestamp: "t1" }, messages: [{ role: "compactionSummary", summary: "Existing native summary" }] },
	{ sourceEntry: { id: "answer", timestamp: "t2" }, messages: [{ role: "assistant", stopReason: "stop", content: [{ type: "thinking", text: "SECRET_THINKING" }, { type: "text", text: "Previous complete answer" }] }] },
	{ sourceEntry: { id: "tools", timestamp: "t3" }, messages: [{ role: "assistant", stopReason: "toolUse", content: [{ type: "text", text: "NOT_A_FINAL_ANSWER" }, { type: "toolCall", id: "call", name: "read", arguments: { path: "fixture" } }] }] },
	{ sourceEntry: { id: "result", timestamp: "t4" }, messages: [{ role: "toolResult", toolCallId: "call", toolName: "read", content: [{ type: "text", text: "Fixture evidence" }], timestamp: 12 }] },
	{ sourceEntry: { id: "latest", timestamp: "t5" }, messages: [{ role: "user", content: "Latest unanswered user", timestamp: 13 }] },
] };
const snapshot = snapshotFromProjection(projection, "session", "latest", 20);
assert.deepEqual(snapshot.messages.map(m => [m.role, m.text]), [["assistant", "Previous complete answer"], ["user", "Latest unanswered user"]]);
assert.equal(snapshot.summaries[0].text, "Existing native summary");
assert.deepEqual(snapshot.evidence[0], { callId: "call", tool: "read", arguments: { path: "fixture" }, text: "Fixture evidence", timestamp: 12 });
projection.entries[5].messages[0].content = "Later edit";
assert.equal(snapshot.messages[1].text, "Latest unanswered user");
assert.equal(snapshot.provenance.messageWatermark, "latest");
assert.equal(snapshotFromProjection(null, "s", null, 1).provenance.source, "unavailable");
const input = budgetInput("Explain", snapshot, [], 4000);
const context = buildContext("knowledge", input);
assert.ok(context.includes("Latest unanswered user"));
assert.ok(!context.includes("SECRET_SYSTEM") && !context.includes("SECRET_THINKING") && !context.includes("NOT_A_FINAL_ANSWER"));
assert.equal(input.refs.length, 0);
const huge = structuredClone(snapshot);
huge.messages[1].text = "当前要求".repeat(3000);
const sharedTeaching = SUMMARY_PROMPT.split("\n\n")[1];
assert.ok(sharedTeaching?.length > 0);
for (const maxTokens of [2000, 4000, 8000]) {
	const truncated = budgetInput("Explain", huge, [{ n: 3, q: "Old question", a: "Chosen answer", ts: 1 }], maxTokens);
	assert.equal(truncated.question, "Explain");
	assert.ok(truncated.snapshot.truncation.truncated > 0);
	assert.ok(truncated.estimatedTokens <= maxTokens, `Budget overflow ${truncated.estimatedTokens}`);
	assert.equal(truncated.refs[0].n, 3);
	assert.ok(truncated.snapshot.messages.some(m => m.text.startsWith("当前要求")));
	for (const mode of ["knowledge", "investigation"] as const) {
		const prompt = buildContext(mode, truncated);
		assert.ok(prompt.includes("Chosen answer"));
		assert.ok(prompt.includes(sharedTeaching), `${mode} receives the same teaching rules as the no-tool summary`);
		assert.ok(approxTokens(prompt + truncated.question) <= maxTokens);
	}
}

let state: InvestigationState = { admitted: 0, completed: 0, pending: [], results: [], terminal: null, summaryDeadline: 123 };
state = investigationReducer(state, { type: "batch", ids: ["one", "two"] }, 1);
assert.equal(toolAdmitted(state, "read", "one"), true);
assert.equal(toolAdmitted(state, "write", "one"), false);
assert.equal(toolAdmitted(state, "bash", "one"), false);
state = investigationReducer(state, { type: "result", id: "two" }, 1);
state = investigationReducer(state, { type: "turnEnd" }, 1);
assert.equal(state.completed, 0);
assert.equal(toolAdmitted(state, "read", "one"), true);
state = investigationReducer(state, { type: "result", id: "one" }, 1);
state = investigationReducer(state, { type: "turnEnd" }, 1);
assert.deepEqual([state.admitted, state.completed, state.pending, state.terminal, state.results], [1, 1, [], "cap", ["two", "one"]]);
state = investigationReducer(state, { type: "batch", ids: ["three"] }, 1);
assert.equal(toolAdmitted(state, "read", "three"), false);
assert.equal(state.admitted, 1);
assert.equal(investigationReducer(state, { type: "stop", reason: "cancel" }, 1).terminal, "cancel");

const qs = parseQuestions(['{"n":3,"q":"Old question","ts":1,"s":"other"}', 'bad', '{"q":"Legacy"}']);
const answers = parseCache(['{"n":3,"q":"Old question","a":"Chosen answer","s":"other","ts":2,"usage":{"input":11,"output":7}}', '{"n":4,"q":"Missing","a":null,"reason":"timeout"}']);
assert.deepEqual(extractRefs("#3 #3 #99"), [3, 99]);
assert.deepEqual(resolveRefs(qs, answers, [3]), [{ n: 3, q: "Old question", a: "Chosen answer", partial: false, ts: 2, s: "other", reason: undefined }]);
assert.equal(buildRefEntries(qs, answers)[0].usage?.input, 11);
assert.deepEqual(trimPairLogLines(["1", "2"], ["a"], 1), { qLines: [], aLines: [] });
assert.deepEqual(mergeAnswerLines(['{"n":3,"a":"first"}'], ['{"n":3,"a":"second"}', '{"n":1}']), ['{"n":1}', '{"n":3,"a":"first"}']);
assert.deepEqual(extractSessionQAPairs([
	{ type: "message", message: { role: "user", content: "Question" } },
	{ type: "message", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "text", text: "Plan" }] } },
	{ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Answer" }] } },
]), [{ q: "Question", a: "Answer" }]);
assert.deepEqual(buildSubprocessFlags("investigation", legacy).slice(0, 2), ["--tools", "read,ls,grep,find"]);
assert.equal(truncateQuestion("Short question"), "Short question");
assert.equal(truncateQuestion("x".repeat(1050)), "x".repeat(1000) + "…");
assert.equal(injectAnswer("Short answer"), "Short answer");
assert.equal(injectAnswer("x".repeat(850)), "x".repeat(800) + "…");
assert.deepEqual(extractRefs("#5 #2 #5 #17"), [2, 5, 17]);
assert.deepEqual(extractRefs("No reference"), []);
assert.deepEqual(parseQuestions(['{"q":"one"}', 'bad', '{"q":"three"}', '{"q":"stable","n":17,"s":"old","ts":4}', '{"a":"not a question"}']), [
	{ q: "one", n: 1, ts: 0, s: undefined },
	{ q: "three", n: 3, ts: 0, s: undefined },
	{ q: "stable", n: 17, ts: 4, s: "old" },
]);
const parsedAnswers = parseCache([
	'{"q":"full","a":"First line\\nSecond line","n":17,"mode":"investigation","uncertain":true,"s":"old","ts":8,"partial":true,"storedTruncated":true,"usage":{"input":100,"output":200,"cacheRead":50,"cacheWrite":10,"cost":0.012}}',
	'{"q":"missing","a":null,"n":18,"reason":"timeout"}',
	'{"q":"legacy","a":"Answer"}', 'bad', '{"q":"invalid","a":42}',
]);
assert.deepEqual(parsedAnswers.map(a => [a.n, a.a, a.mode, a.uncertain, a.s, a.ts, a.reason, a.partial, a.storedTruncated, a.usage]), [
	[17, "First line\nSecond line", "investigation", true, "old", 8, undefined, true, true, { input: 100, output: 200, cacheRead: 50, cacheWrite: 10, cost: 0.012 }],
	[18, null, undefined, false, undefined, undefined, "timeout", false, false, undefined],
	[0, "Answer", undefined, false, undefined, undefined, undefined, false, false, undefined],
]);
assert.deepEqual(parseCache(['{"q":"u","a":"a","usage":{"input":5,"output":"bad"}}'])[0].usage,
	{ input: 5, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 });
const refQuestions = parseQuestions(['{"n":17,"q":"full","ts":4,"s":"old"}', '{"n":18,"q":"missing","ts":5,"s":"new"}', '{"n":19,"q":"unanswered","ts":6,"s":"new"}']);
assert.deepEqual(resolveRefs(refQuestions, parsedAnswers, extractRefs("#17 #17 #18 #19 #99")), [
	{ n: 17, q: "full", a: "First line\nSecond line", partial: true, ts: 8, s: "old", reason: undefined },
	{ n: 18, q: "missing", a: null, partial: false, ts: 5, s: "new", reason: "timeout" },
	{ n: 19, q: "unanswered", a: null, partial: false, ts: 6, s: "new", reason: undefined },
]);
assert.deepEqual(buildRefEntries(refQuestions, parsedAnswers).map(e => [e.n, e.a, e.reason, e.ts, e.partial, e.s, e.usage]), [
	[19, null, undefined, 6, undefined, undefined, undefined],
	[18, null, "timeout", 5, false, undefined, undefined],
	[17, "First line", undefined, 8, true, "old", { input: 100, output: 200, cacheRead: 50, cacheWrite: 10, cost: 0.012 }],
]);
const manyQuestions = Array.from({ length: 25 }, (_, i) => ({ n: i + 1, q: `Q${i + 1}`, ts: i }));
assert.deepEqual(buildRefEntries(manyQuestions, []).map(e => e.n), [25,24,23,22,21,20,19,18,17,16,15,14,13,12,11,10,9,8,7,6,5,4,3,2,1]);
assert.equal(resolveRefs([{ n: 1, q: "saved", ts: 1 }], [{ n: 1, q: "saved", a: "truncated…", uncertain: false, storedTruncated: true }], [1])[0].partial, true);
assert.deepEqual(mergeAnswerLines(['{"n":5,"q":"current"}', 'bad'], ['{"n":2}', '{"n":5,"q":"duplicate"}', '{"q":"legacy","a":"kept"}']),
	['{"n":2}', '{"n":5,"q":"current"}', '{"q":"legacy","a":"kept"}']);
assert.deepEqual(trimPairLogLines(["q1", "q2"], ["a1"], 2), { qLines: ["q1", "q2"], aLines: ["a1"] });
assert.deepEqual(trimPairLogLines(["q1", "q2"], ["a1"], 3), { qLines: ["q1", "q2"], aLines: ["a1"] });
const msg = (role: string, content: unknown, stopReason?: string) => ({ type: "message", message: { role, content, stopReason } });
assert.deepEqual(extractSessionQAPairs([
	msg("user", FORK_THREAD_PREFIX + " context"), msg("assistant", "Do not save injected context", "stop"),
	{ type: "model_change" }, msg("user", "Question one"),
	msg("assistant", [{ type: "thinking", text: "private" }, { type: "toolCall", id: "c", name: "read" }, { type: "text", text: "First" }, { type: "text", text: "Second" }], "stop"),
	msg("toolResult", "not an answer"), msg("assistant", "Third", "stop"),
	msg("user", [{ type: "image", data: "unused" }, { type: "text", text: "Question two" }]),
	msg("assistant", "Plan", "toolUse"), msg("assistant", "Truncated", "length"), msg("assistant", "Aborted", "aborted"), msg("assistant", "Legacy complete"),
	msg("user", "No answer"),
]), [{ q: "Question one", a: "First\nSecond\nThird" }, { q: "Question two", a: "Legacy complete" }]);
assert.deepEqual(extractSessionQAPairs([msg("user", "Interrupted"), msg("assistant", "Partial", "aborted")]), []);
assert.deepEqual(extractSessionQAPairs([]), []);
assert.equal(messageText({ content: [{ type: "thinking", text: "secret" }, { type: "text", text: " Visible " }] }), "Visible");
assert.equal(messageText({ content: [] }), null);
assert.equal(trimTextToTokens("短文本", 400), "短文本");
assert.equal(trimTextToTokens("text", 0), null);
assert.equal(trimTextToTokens("text", -5), null);
assert.ok(approxTokens(trimTextToTokens("重".repeat(300), 100)!) <= 100);
assert.equal(UNCERTAIN_RE.test("我不确定这个方案"), true);
assert.equal(UNCERTAIN_RE.test("答案是42"), false);
for (const q of ["什么是闭包？", "1+1等于几", "如何理解async/await", "解释btw相关代码", "上面这段话"]) assert.equal(classifyQuestion(q), "knowledge");
for (const q of ["查看现在目录未commit内容", "当前分支有哪些改动", "npm install 卡住"]) assert.equal(classifyQuestion(q), "investigation");
assert.deepEqual([resolveMode("auto", "investigation", "1+1"), resolveMode("auto", "auto", "1+1"), resolveMode("auto", "auto", "检查目录")], ["investigation", "knowledge", "investigation"]);
assert.equal(sanitizeSettings({ maxToolTurns: 7 }).maxToolTurns, 5);
assert.equal(sanitizeSettings({ maxToolTurns: 20 }).maxToolTurns, 20);
assert.equal(sanitizeSettings({ pairLimit: 5 }).pairLimit, 300);
assert.deepEqual([sanitizeSettings({ knowledgeThinking: "bogus", investigationThinking: "ultra" }).knowledgeThinking, sanitizeSettings({ knowledgeThinking: "bogus", investigationThinking: "ultra" }).investigationThinking], ["minimal", "default"]);
for (const level of ["default", "off", "minimal", "low", "medium", "high", "xhigh", "max"]) {
	assert.equal(sanitizeSettings({ knowledgeThinking: level }).knowledgeThinking, level);
	assert.equal(sanitizeSettings({ investigationThinking: level }).investigationThinking, level);
}
assert.deepEqual(buildSubprocessFlags("knowledge", sanitizeSettings(undefined)), ["--no-tools", "--no-context-files", "--thinking", "minimal"]);
assert.deepEqual(buildSubprocessFlags("knowledge", sanitizeSettings({ knowledgeModel: "mock", knowledgeThinking: "medium" })), ["--no-tools", "--no-context-files", "--thinking", "medium", "--model", "mock"]);
assert.deepEqual(buildSubprocessFlags("investigation", sanitizeSettings({ investigationModel: "mock", investigationThinking: "high" })), ["--tools", "read,ls,grep,find", "--thinking", "high", "--model", "mock"]);
assert.deepEqual(modelThinkingFlags("default", "default"), []);
for (const maxTokens of [2000, 4000, 8000]) {
	assert.deepEqual(JSON.parse(buildSummaryPrompt("Why failed?", "ENOENT build/index.js", maxTokens)), { question: "Why failed?", investigationRecords: "ENOENT build/index.js", truncation: "Ellipsis marks truncated input records." });
	const summaryInput = buildSummaryPrompt("解释失败原因".repeat(3000), 'ENOENT "文件"\n'.repeat(3000), maxTokens);
	const records = JSON.parse(summaryInput);
	assert.ok(records.question.startsWith("解释失败原因") && records.question.endsWith("…"));
	assert.ok(records.investigationRecords.startsWith("…") && records.investigationRecords.endsWith('ENOENT "文件"\n'));
	assert.ok(approxTokens(SUMMARY_PROMPT + summaryInput) <= maxTokens);
}
const lateFacts = Array.from({ length: 12 }, (_, i) => `FACT_${i + 1}=value${i + 1}\n${"x".repeat(3000)}`).join("\n");
for (const maxTokens of [2000, 4000, 8000]) {
	const summaryInput = buildSummaryPrompt("短问题", lateFacts, maxTokens);
	const records = JSON.parse(summaryInput);
	assert.ok(records.investigationRecords.startsWith("…"), `head omission at ${maxTokens}`);
	assert.ok(records.investigationRecords.includes("FACT_12="), `keep latest fact at ${maxTokens}`);
	assert.equal(records.investigationRecords.includes("FACT_1="), false, `drop oldest fact at ${maxTokens}`);
	assert.ok(approxTokens(SUMMARY_PROMPT + summaryInput) <= maxTokens, `summary overflow ${maxTokens}`);
}
console.log("PASS core behavior, context budget, explicit refs, settings migration, batch safety, legacy storage/reference/save regression");
