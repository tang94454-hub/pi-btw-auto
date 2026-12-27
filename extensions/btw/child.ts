import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { investigationReducer, toolAdmitted, type InvestigationState } from "./core.ts";

export default function (pi: ExtensionAPI) {
	pi.registerFlag("btw-deadline", { type: "string", description: "Internal total execution deadline", default: String(Date.now() + 180000) });
	pi.registerFlag("btw-tool-batches", { type: "string", description: "Internal admitted read-only batch limit", default: "0" });
	let state: InvestigationState = { admitted: 0, completed: 0, pending: [], results: [], terminal: null, summaryDeadline: Date.now() + 180000 };
	const limit = () => {
		const value = Number(pi.getFlag("btw-tool-batches"));
		return Number.isSafeInteger(value) && value >= 0 && value <= 20 ? value : 0;
	};
	pi.on("message_end", event => {
		if (event.message.role !== "assistant") return;
		const ids = event.message.content.filter(c => c.type === "toolCall").map(c => c.id);
		if (ids.length) state = investigationReducer(state, { type: "batch", ids }, limit());
	});
	pi.on("tool_call", (event, ctx) => {
		const deadline = Number(pi.getFlag("btw-deadline"));
		if (Number.isFinite(deadline)) state.summaryDeadline = deadline;
		if (Date.now() >= state.summaryDeadline) {
			state = investigationReducer(state, { type: "stop", reason: "timeout" }, limit());
			ctx.abort();
		}
		if (!toolAdmitted(state, event.toolName, event.toolCallId)) return { block: true, reason: "btw permits only admitted read-only calls within the batch limit" };
	});
	pi.on("tool_execution_end", event => {
		state = investigationReducer(state, { type: "result", id: event.toolCallId }, limit());
	});
	pi.on("turn_end", (_event, ctx) => {
		state = investigationReducer(state, { type: "turnEnd" }, limit());
		if (state.terminal === "cap") {
			console.log(JSON.stringify({ type: "btw_control", terminal: "cap", admitted: state.admitted, completed: state.completed }));
			pi.setActiveTools([]);
			ctx.abort();
		}
	});
}
