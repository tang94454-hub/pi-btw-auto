import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import btw from "../extensions/btw/index.ts";

test("Esc closes the reference picker opened by a trailing # in /btw", async () => {
	const commands = new Map<string, any>();
	btw({ on() {}, registerCommand: (name: string, command: any) => commands.set(name, command) } as unknown as ExtensionAPI);
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "btw-picker-test-"));
	const listeners = new Set<(data: string) => { consume?: boolean } | undefined>();
	const notices: string[] = [];
	let closedByEsc = false;
	const ctx = {
		mode: "tui", cwd,
		sessionManager: { getSessionId: () => "s1", getLeafId: () => null },
		ui: {
			notify: (message: string) => notices.push(message),
			setWidget() {}, setStatus() {},
			onTerminalInput: (listener: any) => { listeners.add(listener); return () => listeners.delete(listener); },
			custom: (factory: any) => new Promise((resolve) => {
				let closed = false;
				const done = (value: unknown) => { closed = true; resolve(value); };
				const component = factory({ requestRender() {} }, { fg: (_c: string, s: string) => s, bold: (s: string) => s }, {}, done);
				component.render(80);
				// Route the key as pi's TUI does: input listeners first; a consumed key never reaches the picker.
				if (![...listeners].some((listener) => listener("\x1b")?.consume)) component.handleInput("\x1b");
				// Record the outcome before closing it ourselves, so a swallowed Esc fails instead of hanging.
				closedByEsc = closed;
				done(null);
			}),
		},
	};
	try {
		await commands.get("btw").handler("#", ctx as unknown as ExtensionCommandContext);
	} finally {
		fs.rmSync(cwd, { recursive: true, force: true });
	}
	assert.ok(closedByEsc, "Esc must reach the picker and close it");
	assert.match(notices.at(-1) ?? "", /Usage: \/btw/);
});
