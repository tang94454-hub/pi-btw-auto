import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { execFileSync } from "node:child_process";
import { runSideProcess, shutdownSideProcesses } from "../extensions/btw/runtime.ts";
import { snapshotFromProjection, buildSummaryPrompt, SUMMARY_PROMPT, type ContextProjection } from "../extensions/btw/core.ts";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "btw-runtime-check-"));
const agentDir = path.join(dir, "agent");
fs.mkdirSync(agentDir);
fs.writeFileSync(path.join(dir, "fixture.txt"), "READ_ONLY_EVIDENCE\n");
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = agentDir;
const requests: Array<{ tools?: Array<{ function: { name: string } }>; messages: Array<{ role: string; content?: string }> }> = [];
const server = http.createServer(async (req, res) => {
	let body = "";
	for await (const chunk of req) body += chunk;
	const request = JSON.parse(body);
	requests.push(request);
	res.writeHead(200, { "Content-Type": "text/event-stream" });
	const send = (delta: unknown, finish: string | null = null) => res.write(`data: ${JSON.stringify({ id: "check", object: "chat.completion.chunk", created: 1, model: "mock", choices: [{ index: 0, delta, finish_reason: finish }], ...(finish ? { usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 } } : {}) })}\n\n`);
	send({ role: "assistant" });
	const prompt = JSON.stringify(request.messages.filter((m: { role: string }) => m.role === "user").at(-1)?.content ?? "");
	if (prompt.includes("HANG")) return;
	const hasResults = request.messages.some((m: { role: string }) => m.role === "tool");
	if (prompt.includes("BATCH") && !hasResults) {
		send({ content: "PLAN_ONLY" });
		send({ tool_calls: [
			{ index: 0, id: "one", type: "function", function: { name: "read", arguments: '{"path":"fixture.txt"}' } },
			{ index: 1, id: "two", type: "function", function: { name: "ls", arguments: '{"path":"."}' } },
			{ index: 2, id: "mutation", type: "function", function: { name: "write", arguments: '{"path":"MUTATED","content":"forbidden"}' } },
			{ index: 3, id: "shell", type: "function", function: { name: "bash", arguments: '{"command":"touch MUTATED"}' } },
			{ index: 4, id: "grep", type: "function", function: { name: "grep", arguments: '{"pattern":"READ_ONLY_EVIDENCE","path":".","glob":"fixture.txt"}' } },
			{ index: 5, id: "find", type: "function", function: { name: "find", arguments: '{"pattern":"fixture*","path":"."}' } },
		] });
		send({}, "tool_calls");
	} else {
		send({ reasoning_content: "PRIVATE_THINKING" });
		send({ content: "正文开始" });
		await new Promise(resolve => setTimeout(resolve, 150));
		send({ content: "。READ_ONLY_EVIDENCE" });
		send({}, "stop");
	}
	res.end("data: [DONE]\n\n");
});
await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
const address = server.address();
assert.ok(address && typeof address === "object");
fs.writeFileSync(path.join(agentDir, "models.json"), JSON.stringify({ providers: { mock: { baseUrl: `http://127.0.0.1:${address.port}/v1`, api: "openai-completions", apiKey: "fixture", models: [{ id: "mock", name: "Mock", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32768, maxTokens: 2048 }] } } }));
const binary = process.env.PI_BINARY ?? "pi";
const child = new URL("../extensions/btw/child.ts", import.meta.url).pathname;
const base = ["--offline", "--no-extensions", "-e", child, "--no-skills", "--no-context-files", "--no-prompt-templates", "--no-approve", "--no-session", "--mode", "json", "--model", "mock/mock"];
const invoke = (question: string, limit: number) => ({ command: binary, args: [...base, ...(limit ? ["--tools", "read,ls,grep,find"] : ["--no-tools"]), "--btw-tool-batches", String(limit), question] });
const waitForRequest = async (after: number) => {
	// Real `pi` startup alone is ~5s here (measured startupMs 4.9s on an idle run), so a 10s
	// deadline for a whole capped turn fails whenever the machine is busy.
	const deadline = Date.now() + 30000;
	while (requests.length <= after && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
	assert.ok(requests.length > after, "Mock provider received the pending request");
};
try {
	const before = requests.length;
	const texts: string[] = [];
	const capped = await runSideProcess(invoke("BATCH", 1), dir, { timeoutMs: 30000, captureTranscript: true, onText: text => texts.push(text) });
	assert.equal(capped.turnLimited, true);
	assert.deepEqual(capped.batches, { admitted: 1, completed: 1 });
	assert.equal(capped.answer, null);
	assert.equal(texts.length, 0);
	assert.ok(capped.transcript?.includes("READ_ONLY_EVIDENCE"));
	assert.ok(capped.transcript?.includes("fixture.txt"));
	assert.equal(fs.existsSync(path.join(dir, "MUTATED")), false);
	assert.equal(requests.length - before, 1);
	assert.deepEqual(requests.at(-1)?.tools?.map(t => t.function.name).sort(), ["find", "grep", "ls", "read"]);
	assert.deepEqual(capped.usage, { input: 11, output: 7, cacheRead: 0, cacheWrite: 0, cost: 0 });
	assert.ok(capped.timing.firstToolMs !== null && capped.timing.tools.length === 6);
	assert.ok(capped.transcript?.includes("fixture.txt:1: READ_ONLY_EVIDENCE"), capped.transcript ?? "missing grep result");
	const summaryInvocation = invoke(buildSummaryPrompt("What is in fixture.txt?", capped.transcript!), 0);
	summaryInvocation.args.splice(summaryInvocation.args.length - 1, 0, "--system-prompt", SUMMARY_PROMPT);
	const summary = await runSideProcess(summaryInvocation, dir, { timeoutMs: 30000, streamAnswer: true, onText: text => texts.push(text) });
	assert.equal(summary.answer, "正文开始。READ_ONLY_EVIDENCE");
	assert.ok(texts.includes("正文开始"));
	assert.ok(texts.every(text => !text.includes("PRIVATE_THINKING")));
	assert.equal(requests.at(-1)?.tools?.length ?? 0, 0);
	assert.ok(summary.timing.firstTextMs !== null && summary.timing.totalMs > summary.timing.firstTextMs);
	const ordinaryTexts: string[] = [];
	const ordinary = await runSideProcess(invoke("BATCH", 2), dir, { timeoutMs: 30000, onText: text => ordinaryTexts.push(text) });
	assert.equal(ordinary.answer, "正文开始。READ_ONLY_EVIDENCE");
	assert.deepEqual(ordinaryTexts, ["正文开始。READ_ONLY_EVIDENCE"]);
	const hangStart = requests.length;
	// This deadline IS the behaviour under test: it must fire near 10s (asserted below).
	const timed = await runSideProcess(invoke("HANG_TIMEOUT", 0), dir, { timeoutMs: 10000 });
	assert.equal(timed.timedOut, true);
	assert.ok(timed.timing.totalMs < 12000);
	assert.ok(JSON.stringify(requests.slice(hangStart)).includes("HANG_TIMEOUT"));
	const controller = new AbortController();
	const cancelStart = requests.length;
	const cancelledPromise = runSideProcess(invoke("HANG_CANCEL", 0), dir, { timeoutMs: 15000, signal: controller.signal });
	await waitForRequest(cancelStart);
	controller.abort();
	assert.equal((await cancelledPromise).cancelled, true);
	const shutdownStart = requests.length;
	const stoppedPromise = runSideProcess(invoke("HANG_SHUTDOWN", 0), dir, { timeoutMs: 15000 });
	await waitForRequest(shutdownStart);
	const shutdownAt = Date.now();
	shutdownSideProcesses();
	await stoppedPromise;
	assert.ok(Date.now() - shutdownAt < 2000);
	assert.equal(execFileSync("ps", ["-o", "args=", "--ppid", String(process.pid)], { encoding: "utf8" }).trim(), "ps -o args= --ppid " + process.pid);

	const malformed = await runSideProcess({ command: process.execPath, args: ["-e", "console.log('not-json'); setTimeout(() => {}, 10000)"] }, dir, { timeoutMs: 3000 });
	assert.match(malformed.spawnError ?? "", /^Invalid Pi protocol JSON:/);
	assert.equal(malformed.answer, null);
	assert.equal(malformed.timedOut, false);
	const callbackFailure = await runSideProcess({ command: process.execPath, args: ["-e", "console.log(JSON.stringify({type:'message_update',assistantMessageEvent:{type:'text_delta',delta:'answer'}})); setTimeout(() => {}, 10000)"] }, dir, { timeoutMs: 3000, streamAnswer: true, onText: () => { throw new Error("render failure"); } });
	assert.equal(callbackFailure.spawnError, "Pi protocol handler failed: render failure");
	assert.equal(callbackFailure.answer, null);
	assert.equal(callbackFailure.timedOut, false);
	const truncated = await runSideProcess({ command: process.execPath, args: ["-e", "console.log(JSON.stringify({type:'message_end',message:{role:'assistant',stopReason:'length',content:[{type:'text',text:'partial'}]}}))"] }, dir, { timeoutMs: 3000 });
	assert.equal(truncated.spawnError, "输出被额度截断");
	assert.equal(truncated.answer, null);
	assert.equal(truncated.timedOut, false);
	const stopped = await runSideProcess({ command: process.execPath, args: ["-e", "console.log(JSON.stringify({type:'message_end',message:{role:'assistant',stopReason:'stop',content:[{type:'text',text:'complete'}]}}))"] }, dir, { timeoutMs: 3000 });
	assert.equal(stopped.spawnError, null);
	assert.equal(stopped.answer, "complete");

	const probe = path.join(dir, "projection.ts");
	const output = path.join(dir, "projection.json");
	fs.writeFileSync(probe, `import {SessionManager} from '@earendil-works/pi-coding-agent'; import fs from 'node:fs';
	export default function(pi) { pi.on('session_start',(_,ctx)=>{
	const sm=SessionManager.inMemory();
	const root=sm.appendMessage({role:'user',content:'COMPACTED_SECRET',timestamp:1});
	sm.appendMessage({role:'assistant',content:[{type:'text',text:'ABANDONED_SECRET'}],stopReason:'stop',timestamp:2});
	sm.branch(root);
	const kept=sm.appendMessage({role:'user',content:'DELETE_SECRET',timestamp:3});
	const replaced=sm.appendMessage({role:'assistant',content:[{type:'text',text:'REPLACE_SECRET'}],stopReason:'stop',timestamp:4});
	sm.appendCompaction('NATIVE_SUMMARY',kept,1000);
	sm.appendContextEdit(kept,null);
	sm.appendContextEdit(replaced,{content:'REPLACED_VALUE'});
	sm.appendMessage({role:'user',content:'LATEST_UNANSWERED',timestamp:5});
	const projection=sm.buildSessionProjection();
	fs.writeFileSync(${JSON.stringify(output)},JSON.stringify(projection)); ctx.shutdown();
	}); }`);
	execFileSync(binary, ["--offline", "--no-extensions", "-e", probe, "--no-session", "-p"], { cwd: dir, env: process.env, timeout: 10000 });
	const projection = JSON.parse(fs.readFileSync(output, "utf8")) as ContextProjection;
	const projected = snapshotFromProjection(projection, "fixture", "leaf", 10);
	assert.deepEqual(projected.messages.map(m => m.text), ["REPLACED_VALUE", "LATEST_UNANSWERED"]);
	assert.equal(projected.summaries[0].text, "NATIVE_SUMMARY");
	assert.ok(!JSON.stringify(projected).includes("SECRET"));
	console.log("PASS actual Pi projection, parallel completed cap, next batch absent, mutation blocked, no-tool summary, answer-only streaming, actual usage, timeout/cancel/shutdown");
	console.log(JSON.stringify({ capped: capped.timing, summary: summary.timing, artifactDir: dir }));
} finally {
	server.closeAllConnections();
	await new Promise<void>(resolve => server.close(() => resolve()));
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	if (!process.env.BTW_KEEP_TEST_ARTIFACTS) fs.rmSync(dir, { recursive: true, force: true });
}
