import { spawn, type ChildProcess } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { performance } from "node:perf_hooks";
import { createUsageTotals, messageText, type UsageTotals } from "./core.ts";

const active = new Set<ChildProcess>();
export const LENGTH_ERROR = "输出被额度截断";
export function killProcessGroup(proc: ChildProcess): void {
	if (proc.pid && process.platform !== "win32") {
		try { process.kill(-proc.pid, "SIGKILL"); return; } catch {}
	}
	proc.kill("SIGKILL");
}
export function shutdownSideProcesses(): void {
	for (const proc of active) killProcessGroup(proc);
}
process.on("exit", shutdownSideProcesses);

export interface StageTiming {
	spawnMs: number | null;
	startupMs: number | null;
	firstTextMs: number | null;
	firstToolMs: number | null;
	tools: Array<{ name: string; durationMs: number }>;
	totalMs: number;
}
export interface SideProcessResult {
	answer: string | null;
	timedOut: boolean;
	cancelled: boolean;
	spawnError: string | null;
	stderrTail: string;
	turnLimited: boolean;
	transcript: string | null;
	usage: UsageTotals;
	timing: StageTiming;
	batches: { admitted: number; completed: number };
}
const isCapControl = (event: { type?: unknown; terminal?: unknown }) => event?.type === "btw_control" && event.terminal === "cap";
export function runSideProcess(
	invocation: { command: string; args: string[] }, cwd: string,
	opts: { timeoutMs: number; signal?: AbortSignal; captureTranscript?: boolean; streamAnswer?: boolean;
		onText?: (text: string) => void; onTool?: (tool: string) => void; onUsage?: (usage: UsageTotals) => void },
): Promise<SideProcessResult> {
	return new Promise(resolve => {
		const started = performance.now();
		const timing: StageTiming = { spawnMs: null, startupMs: null, firstTextMs: null, firstToolMs: null, tools: [], totalMs: 0 };
		const result: SideProcessResult = { answer: null, timedOut: false, cancelled: false, spawnError: null, stderrTail: "", turnLimited: false, transcript: null, usage: createUsageTotals(), timing, batches: { admitted: 0, completed: 0 } };
		if (opts.signal?.aborted) { result.cancelled = true; resolve(result); return; }
		const proc = spawn(invocation.command, invocation.args, { cwd, shell: false, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32", env: { ...process.env, ...(process.platform === "linux" ? { PATH: `/usr/bin:/bin:${process.env.PATH ?? ""}` } : {}) } });
		active.add(proc);
		const decoder = new StringDecoder("utf8");
		const toolStarts = new Map<string, { name: string; start: number }>();
		let buffer = "";
		let text = "";
		let settled = false;
		let transcript = "";
		let transcriptTruncated = false;
		const capture = (value: string) => {
			if (!opts.captureTranscript || !value) return;
			const entry = value.length > 2000 ? value.slice(0, 2000) + " [truncated]" : value;
			transcript += entry + "\n";
			if (transcript.length > 12000) { transcript = transcript.slice(-12000); transcriptTruncated = true; }
		};
		const elapsed = () => Math.round(performance.now() - started);
		const settle = () => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			opts.signal?.removeEventListener("abort", cancel);
			active.delete(proc);
			timing.totalMs = elapsed();
			result.transcript = transcript ? (transcriptTruncated ? "[Earlier records omitted]\n" : "") + transcript : null;
			resolve(result);
		};
		const cancel = () => { result.cancelled = true; killProcessGroup(proc); };
		opts.signal?.addEventListener("abort", cancel, { once: true });
		const timer = setTimeout(() => { result.timedOut = true; killProcessGroup(proc); }, Math.max(1, opts.timeoutMs));
		proc.once("spawn", () => { timing.spawnMs = elapsed(); });
		const parse = (line: string) => {
			if (!line.trim() || line.length > 1024 * 1024) return;
			let event;
			try {
				event = JSON.parse(line);
			} catch (error) {
				result.spawnError = `Invalid Pi protocol JSON: ${error instanceof Error ? error.message : String(error)}`;
				result.answer = null;
				killProcessGroup(proc);
				return;
			}
			try {
				if (timing.startupMs === null) timing.startupMs = elapsed();
				if (isCapControl(event)) {
					result.turnLimited = true;
					result.batches = { admitted: event.admitted, completed: event.completed };
					killProcessGroup(proc);
				} else if (event.type === "message_start" && event.message?.role === "assistant") {
					text = "";
				} else if (event.type === "message_update" && event.assistantMessageEvent?.type === "text_delta") {
					const delta = event.assistantMessageEvent.delta;
					if (typeof delta === "string") {
						text = (text + delta).slice(0, 1000000);
						if (timing.firstTextMs === null) timing.firstTextMs = elapsed();
						if (opts.streamAnswer) opts.onText?.(text);
					}
				} else if (event.type === "message_end" && event.message?.role === "assistant") {
					const msg = event.message;
					if (msg.stopReason === "error") result.spawnError = msg.errorMessage ?? "Provider error";
					if (msg.stopReason === "length") result.spawnError = LENGTH_ERROR;
					if (msg.stopReason === "toolUse") result.batches.admitted++;
					const u = msg.usage;
					if (u) {
						for (const key of ["input", "output", "cacheRead", "cacheWrite"] as const) if (typeof u[key] === "number" && Number.isFinite(u[key])) result.usage[key] += u[key];
						if (typeof u.cost?.total === "number") result.usage.cost += u.cost.total;
						opts.onUsage?.({ ...result.usage });
					}
					if (msg.stopReason === "stop" && !msg.content?.some((c: { type: string }) => c.type === "toolCall")) {
						result.answer = messageText(msg);
						if (result.answer && !opts.streamAnswer) opts.onText?.(result.answer);
					}
					capture(JSON.stringify({ role: "assistant", stopReason: msg.stopReason, text: messageText(msg), calls: msg.content?.filter((c: { type: string }) => c.type === "toolCall") }));
				} else if (event.type === "message_end" && event.message?.role === "toolResult") {
					capture(JSON.stringify({ role: "toolResult", tool: event.message.toolName, callId: event.message.toolCallId, timestamp: event.message.timestamp, text: messageText(event.message), isError: event.message.isError }));
				} else if (event.type === "turn_end" && event.toolResults?.length && !result.turnLimited) {
					result.batches.completed++;
				} else if (event.type === "tool_execution_start") {
					if (timing.firstToolMs === null) timing.firstToolMs = elapsed();
					toolStarts.set(event.toolCallId, { name: event.toolName, start: performance.now() });
					opts.onTool?.(event.toolName);
				} else if (event.type === "tool_execution_end") {
					const start = toolStarts.get(event.toolCallId);
					if (start) { timing.tools.push({ name: start.name, durationMs: Math.round(performance.now() - start.start) }); toolStarts.delete(event.toolCallId); }
				}
			} catch (error) {
				result.spawnError = `Pi protocol handler failed: ${error instanceof Error ? error.message : String(error)}`;
				result.answer = null;
				killProcessGroup(proc);
			}
		};
		proc.stdout.on("data", chunk => {
			buffer += decoder.write(chunk);
			if (buffer.length > 4 * 1024 * 1024) { result.spawnError = "Output exceeded protocol buffer limit"; killProcessGroup(proc); return; }
			let index: number;
			while ((index = buffer.indexOf("\n")) >= 0) { const line = buffer.slice(0, index); buffer = buffer.slice(index + 1); parse(line); }
		});
		// The child announces the cap with console.log. Compiled pi sends that to stdout, but the npm
		// (node) build reroutes extension console output to stderr to keep the JSON stream clean.
		let errBuffer = "";
		proc.stderr.on("data", chunk => {
			const textChunk = chunk.toString();
			result.stderrTail = (result.stderrTail + textChunk).slice(-4096);
			errBuffer = (errBuffer + textChunk).slice(-64 * 1024);
			let index: number;
			while ((index = errBuffer.indexOf("\n")) >= 0) {
				const line = errBuffer.slice(0, index);
				errBuffer = errBuffer.slice(index + 1);
				if (!line.includes('"btw_control"')) continue;
				try {
					const event = JSON.parse(line);
					if (isCapControl(event) && !result.turnLimited) {
						result.turnLimited = true;
						result.batches = { admitted: event.admitted, completed: event.completed };
						killProcessGroup(proc);
					}
				} catch { /* ordinary stderr text */ }
			}
		});
		proc.once("error", error => { result.spawnError = error.message; settle(); });
		proc.once("close", code => { if (code && !result.timedOut && !result.cancelled && !result.turnLimited) result.spawnError ??= `Pi exited with code ${code}`; buffer += decoder.end(); if (buffer.trim()) parse(buffer); settle(); });
	});
}
