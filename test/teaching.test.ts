import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { snapshotFromProjection, approxTokens, type ContextProjection } from "../extensions/btw/core.ts";
import {
	teachingReducer, canAcceptAnswer, anchorFromProjection, validateAnchorPointer,
	parseTeacherAnnotation, saveThread, loadThread, listThreads, attachAnchor, recordTurn,
	emptyThread, buildTeachingQuestion, buildTeachingSystemPrompt, anchorChangeNote,
	MAX_TEACHING_BYTES, MAX_TEACHING_ANSWER_CHARS, teachingAnswerBody, teachingGenerationTokens, validateTeachingReferences, teachingCapacityReason, fitsTeachingStorage, type TeachingState, type TeachingThread, type TeachingTurn,
} from "../extensions/btw/teaching.ts";

let state: TeachingState = { kind: "selecting", generation: 0 };
state = teachingReducer(state, { type: "selected", threadId: "th1", anchorId: "an1" });
assert.equal(state.kind, "ready");
state = teachingReducer(state, { type: "ask", requestId: "r1" });
assert.equal(state.kind, "answering");
assert.equal(canAcceptAnswer(state, "r1", 0), true);
assert.equal(canAcceptAnswer(state, "late", 0), false);
const late = teachingReducer(state, { type: "answered", requestId: "late" });
assert.equal(late.kind, "answering");
state = teachingReducer(state, { type: "cancel" });
assert.equal(state.kind, "ready");
assert.equal(state.generation, 1);
assert.equal(canAcceptAnswer({ kind: "answering", generation: 0, threadId: "th1", anchorId: "an1", requestId: "r1" }, "r1", 0), true);
state = teachingReducer(state, { type: "ask", requestId: "r2" });
state = teachingReducer(state, { type: "invalidate", reason: "shutdown" });
assert.equal(state.kind, "invalidated");
assert.equal(canAcceptAnswer(state, "r2", 1), false);
const closed = teachingReducer(state, { type: "close" });
assert.equal(closed.kind, "closed");
assert.equal(teachingReducer(closed, { type: "selected", threadId: "x", anchorId: "y" }).kind, "closed");

const projection: ContextProjection = { entries: [
	{ sourceEntry: { id: "kept", timestamp: "t1" }, messages: [{ role: "user", content: "VISIBLE_USER", timestamp: 1 }] },
	{ sourceEntry: { id: "ans", timestamp: "t2" }, messages: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "VISIBLE_ANSWER" }] }] },
] };
const rawSecret = { entries: [...projection.entries, { type: "message", id: "gone", message: { role: "user", content: "REMOVED_SECRET" } }] };
const anchor = anchorFromProjection(projection, "sess", "ans", 10);
assert.deepEqual(anchor.snapshot.messages.map((m) => m.text), ["VISIBLE_USER", "VISIBLE_ANSWER"]);
assert.ok(!JSON.stringify(anchor.snapshot).includes("REMOVED_SECRET"));
assert.equal(validateAnchorPointer("ans", [{ id: "kept" }, { id: "ans" }]), null);
assert.equal(validateAnchorPointer("gone", [{ id: "ans" }]), "source entry gone missing");
const missing = anchorFromProjection(null, "sess", "ans", 10, ["source entry gone missing"]);
assert.equal(missing.snapshot.provenance.source, "unavailable");
assert.ok(missing.coverage.gaps.includes("source entry gone missing"));
assert.ok(!JSON.stringify(missing).includes("REMOVED_SECRET"));
assert.ok(JSON.stringify(rawSecret).includes("REMOVED_SECRET"));

const parsed = parseTeacherAnnotation("answer\n```btw-concepts\n{\"concepts\":[{\"id\":\"c1\",\"meaning\":\"closure\",\"relation\":\"new\"}],\"links\":[{\"conceptId\":\"c1\",\"relation\":\"new\"}]}\n```", new Set(), "t1");
assert.equal(parsed.concepts[0].id, "c1");
assert.equal(parsed.concepts[0].kind, "inferred");
assert.deepEqual(parsed.links, [{ conceptId: "c1", relation: "new" }]);
assert.equal(parseTeacherAnnotation("```btw-concepts\nnot json\n```", new Set(), "t1").rejected, 1);
assert.equal(parseTeacherAnnotation("```btw-concepts\n{\"concepts\":[{\"id\":\"c1\",\"meaning\":\"x\",\"relation\":\"invented\"}]}\n```", new Set(), "t1").concepts.length, 0);
const spoof = parseTeacherAnnotation("```btw-concepts\n{\"concepts\":[{\"id\":\"c1\",\"meaning\":\"x\",\"relation\":\"new\"}],\"links\":[{\"conceptId\":\"secret-file\",\"relation\":\"reuse\"}]}\n```", new Set(), "t1");
assert.equal(spoof.links.length, 0);
assert.equal(spoof.rejected, 1);
const unknownFrom = parseTeacherAnnotation("```btw-concepts\n{\"concepts\":[{\"id\":\"c2\",\"meaning\":\"x\",\"relation\":\"extension\",\"from\":\"missing\"}]}\n```", new Set(["c1"]), "t1");
assert.equal(unknownFrom.concepts.length, 0);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "btw-teaching-"));
const qa = path.join(dir, "answers.jsonl");
fs.writeFileSync(qa, "{\"n\":1,\"q\":\"keep\",\"a\":\"QA_LIBRARY\"}\n");
let thread = emptyThread(1);
thread = attachAnchor(thread, anchor, 2);
const turn: TeachingTurn = {
	id: "tu1", anchorId: anchor.id, requestId: "r1", generation: 0, question: "What is this?", answer: "A closure.",
	status: "complete", usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, cost: 0 },
	provenance: [{ kind: "stated", sourceIds: [], text: "What is this?" }], conceptLinks: [],
};
thread = recordTurn(thread, turn, 3);
const saved = saveThread(path.join(dir, "teaching"), thread);
assert.equal(saved.ok, true);
assert.equal(fs.readFileSync(qa, "utf8"), "{\"n\":1,\"q\":\"keep\",\"a\":\"QA_LIBRARY\"}\n");
const loaded = loadThread(path.join(dir, "teaching"), thread.id);
assert.equal(loaded.ok, true);
if (loaded.ok) assert.equal(loaded.thread.turns[0].question, "What is this?");
assert.equal(listThreads(path.join(dir, "teaching"))[0].id, thread.id);
assert.equal(loadThread(path.join(dir, "teaching"), "../escape").ok, false);
const huge = emptyThread(1);
huge.turns = [{ ...turn, answer: "x".repeat(MAX_TEACHING_BYTES) }];
assert.equal(saveThread(path.join(dir, "teaching"), huge).ok, false);
assert.equal(fs.readFileSync(qa, "utf8"), "{\"n\":1,\"q\":\"keep\",\"a\":\"QA_LIBRARY\"}\n");

const next = anchorFromProjection({ entries: [
	{ sourceEntry: { id: "kept", timestamp: "t1" }, messages: [{ role: "user", content: "NEW_USER", timestamp: 5 }] },
] }, "sess", "kept", 20);
const note = anchorChangeNote(anchor, next);
assert.match(note, /moved from ans to kept/);
assert.match(note, /concepts stay inferred/);
const prompt = buildTeachingQuestion("Why this branch?", attachAnchor(emptyThread(1), anchor, 1), 4000);
assert.ok(prompt.question.includes("Why this branch?"));
assert.ok(prompt.question.includes("VISIBLE_USER"));
assert.ok(!prompt.question.includes("REMOVED_SECRET"));
assert.ok(buildTeachingSystemPrompt().includes("Continuous teaching thread"));
assert.ok(snapshotFromProjection(projection, "s", "ans", 1).messages[0].text === "VISIBLE_USER");
const hostile = structuredClone(thread);
hostile.id = "../answers";
assert.equal(saveThread(path.join(dir, "teaching"), hostile).ok, false);
const savedPath = path.join(dir, "teaching", `${thread.id}.json`);
const original = fs.readFileSync(savedPath, "utf8");
for (const change of [
 (t: TeachingThread) => { t.id = "another-id"; },
 (t: TeachingThread) => { t.concepts = undefined as unknown as TeachingThread["concepts"]; },
 (t: TeachingThread) => { t.turns[0].anchorId = "missing-anchor"; },
 (t: TeachingThread) => { t.turns[0].answer = "\x1b[2Jspoof"; },
 (t: TeachingThread) => { t.currentAnchorId = "missing-anchor"; },
]) {
 const corrupt = structuredClone(thread); change(corrupt);
 fs.writeFileSync(savedPath, JSON.stringify({ version: 1, thread: corrupt }));
 assert.equal(loadThread(path.join(dir, "teaching"), thread.id).ok, false);
}
fs.writeFileSync(savedPath, original);
fs.writeFileSync(path.join(dir, "not-a-dir"), "UNCHANGED");
assert.equal(saveThread(path.join(dir, "not-a-dir"), thread).ok, false);
assert.equal(fs.readFileSync(path.join(dir, "not-a-dir"), "utf8"), "UNCHANGED");
const longHistory = structuredClone(thread);
longHistory.turns = Array.from({ length: 40 }, (_, i) => ({ ...turn, id: `turn-${i}`, question: "old question".repeat(100), answer: "旧解释".repeat(1000) }));
for (const maxTokens of [2000, 4000, 8000]) {
 const bounded = buildTeachingQuestion("预算测试", longHistory, maxTokens);
 assert.equal(JSON.parse(bounded.question).question, "预算测试");
 assert.ok(bounded.omitted > 0);
 assert.ok(bounded.estimatedTokens <= maxTokens);
 assert.ok(approxTokens(buildTeachingSystemPrompt() + bounded.question + JSON.stringify(bounded.history)) <= maxTokens);
 assert.ok(bounded.history.every(h => h.answer === "旧解释".repeat(1000)), "retained answers are whole, never silently sliced");
}
for (const concept of [
 { id: "bad", meaning: "x", relation: "new", from: "" },
 { id: "bad", meaning: "\x1b[2J", relation: "new" },
 { id: "bad", meaning: "\x9b2J", relation: "new" },
]) {
 const invalid = parseTeacherAnnotation("```btw-concepts\n" + JSON.stringify({ concepts: [concept] }) + "\n```", new Set(), "tu1");
 assert.equal(invalid.concepts.length, 0);
 assert.equal(invalid.rejected, 1);
}
const failed = recordTurn(thread, { ...turn, id: "failed", status: "error", answer: "（未完成：网络错误）" }, 4);
assert.ok(failed.unresolved.includes("failed"));
const full = structuredClone(thread);
full.turns = Array.from({ length: 256 }, (_, i) => ({ ...turn, id: `cap-${i}`, requestId: `req-${i}` }));
const beforeReject = JSON.stringify(full);
assert.match(teachingCapacityReason(full, "REJECT" ) ?? "", /数量上限/);
assert.equal(JSON.stringify(full), beforeReject);
assert.equal(saveThread(path.join(dir, "teaching"), full).ok, true);
const byteFull = structuredClone(thread);
byteFull.turns = Array.from({ length: 10 }, (_, i) => ({ ...turn, id: `byte-${i}`, requestId: `req-${i}`, answer: "你好".repeat(8000) }));
assert.equal(fitsTeachingStorage(byteFull), true);
assert.match(teachingCapacityReason(byteFull, "REJECT") ?? "", /容量上限/);
assert.equal(fitsTeachingStorage(recordTurn(byteFull, { ...turn, id: "overflow", answer: "你好".repeat(8000) }, 5)), false);
const ansi = anchorFromProjection({ entries: [{ sourceEntry: { id: "ansi", timestamp: "t" }, messages: [{ role: "user", content: "\x1b[31mVISIBLE\x1b[0m", timestamp: 1 }] }] }, "sess", "ansi", 1);
assert.equal(ansi.snapshot.messages[0].text, "VISIBLE");
assert.ok(ansi.coverage.gaps.some(g => g.includes("控制字符")));
assert.equal(saveThread(path.join(dir, "teaching"), attachAnchor(emptyThread(1), ansi, 1)).ok, true);
const requestProjection: ContextProjection = { entries: [{ sourceEntry: { id: "request", timestamp: "t" }, messages: [{ role: "assistant", stopReason: "toolUse", content: [
 { type: "thinking", text: "PRIVATE_REASONING" }, { type: "text", text: "先读取源码" }, { type: "toolCall", id: "call-1", name: "read", arguments: { path: "fixture.ts" } },
] }] }] };
const requestAnchor = anchorFromProjection(requestProjection, "sess", "request", 1);
assert.match(requestAnchor.snapshot.messages[0].text, /公开计划\/请求/);
assert.match(requestAnchor.snapshot.evidence[0].text, /不证明已执行/);
assert.match(String(requestAnchor.snapshot.evidence[0].arguments), /fixture.ts/);
assert.ok(!JSON.stringify(requestAnchor).includes("PRIVATE_REASONING"));
const toolError = { role: "toolResult", content: "ENOENT", toolName: "read", toolCallId: "call-1", isError: true };
const errorAnchor = anchorFromProjection({ entries: [...requestProjection.entries, { sourceEntry: { id: "result", timestamp: "t" }, messages: [toolError] }] }, "sess", "result", 1);
assert.match(errorAnchor.snapshot.evidence[0].text, /工具返回错误/);
assert.equal(teachingGenerationTokens(4000, { contextWindow: 8192, maxTokens: 2048 }), 2048);
assert.equal(teachingGenerationTokens(6000, { contextWindow: 8192, maxTokens: 4096 }), 2042);
assert.equal(teachingGenerationTokens(8192, { contextWindow: 8192, maxTokens: 4096 }), 0);
const answerFirst = buildTeachingQuestion("怎样保存，为什么未解决？", failed, 4000);
const requestBody = JSON.parse(answerFirst.question);
const repositoryHost = JSON.parse(buildTeachingQuestion("保存在哪里？", failed, 4000, undefined, "btw/teaching").question);
assert.ok(repositoryHost.hostFacts.runtime.save.includes("under btw/teaching;"));
assert.ok(!repositoryHost.hostFacts.runtime.save.includes(".pi/btw/teaching"));
assert.equal(requestBody.hostFacts.history.latestTurnStatus, "error");
assert.equal(requestBody.hostFacts.history.excludedIncompleteTurns, 1);
assert.equal(requestBody.hostFacts.runtime.conceptRecording, "paused; old archives preserved, not automatically injected");
assert.equal(requestBody.concepts, undefined);
assert.deepEqual(validateTeachingReferences("已有 [来源:host:runtime] 和未知 [来源:invented]", answerFirst.sources), [
 { id: "host:runtime", kind: "host", verified: true }, { id: "invented", kind: "message", verified: false },
]);
const intact = recordTurn(thread, { ...turn, id: "long-answer", answer: "完整讲解".repeat(5000) + "END" }, 5);
assert.ok(intact.turns.at(-1)!.answer!.length > 16000);
assert.ok(intact.turns.at(-1)!.answer!.length < MAX_TEACHING_ANSWER_CHARS);
assert.equal(saveThread(path.join(dir, "teaching"), intact).ok, true);
const restoredLong = loadThread(path.join(dir, "teaching"), intact.id);
assert.ok(restoredLong.ok && restoredLong.thread.turns.at(-1)!.answer!.endsWith("END"));
const crowdedRefs = validateTeachingReferences(Array.from({ length: 129 }, (_, index) => `[来源:unknown-${index}]`).join(" "), []);
assert.equal(crowdedRefs.length, 128);
assert.match(crowdedRefs.at(-1)!.id, /超限/);
assert.equal(validateTeachingReferences(`[来源:${"很".repeat(201)}]`, [])[0].verified, false);
const byteCrowded = structuredClone(thread);
byteCrowded.anchors[0].snapshot.messages[0].text = "工".repeat(100000);
assert.ok(fitsTeachingStorage(byteCrowded));
assert.match(teachingCapacityReason(byteCrowded, "still short")!, /容量/);
const linksOnly = { ...turn, conceptLinks: [{ conceptId: "existing", relation: "reuse" as const }], answer: '完整回答\n```btw-concepts\n{"links":[{"conceptId":"existing","relation":"reuse"}]}\n```' };
assert.equal(teachingAnswerBody(linksOnly, []), "完整回答");
assert.ok(linksOnly.answer.endsWith("```"), "legacy archive remains unchanged");
fs.rmSync(dir, { recursive: true, force: true });
console.log("PASS teaching state, schema/path corruption, bounded history/storage, annotation and QA regression");
