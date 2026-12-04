/**
 * End-to-end smoke test for the ACP transport: no pi imports, just Junie.
 *
 *   node test/acp-smoke.ts              # uses junie-lite
 *   JUNIE_SMOKE_MODEL=claude-sonnet-5-5 node test/acp-smoke.ts
 *
 * Skips (exit 0) when the junie executable is missing or not authenticated.
 */

import assert from "node:assert/strict";
import { JunieAcpClient } from "../src/acp.ts";

const model = process.env.JUNIE_SMOKE_MODEL?.trim() || "junie-lite";
const prompt = "Reply with exactly the word PONG and nothing else.";

const client = new JunieAcpClient({
	command: process.env.JUNIE_BIN?.trim() || "junie",
	cwd: process.cwd(),
	onLog: (line) => {
		if (process.env.JUNIE_ACP_DEBUG === "1") console.error(`[junie] ${line}`);
	},
});

const chunks: string[] = [];
let sessionId: string | undefined;
let billedCost: number | undefined;

try {
	sessionId = await client.newSession(process.cwd());
	console.log(`session: ${sessionId}`);

	await client.setModel(sessionId, model);
	console.log(`model:   ${model}`);

	const result = await client.prompt(
		sessionId,
		[{ type: "text", text: prompt }],
		{
			onCost: (cost) => {
				billedCost = cost.amount;
			},
			onUpdate: (update) => {
				if (update.sessionUpdate === "agent_message_chunk") {
					const content = update.content as { type?: string; text?: string } | undefined;
					if (content?.type === "text" && typeof content.text === "string") {
						chunks.push(content.text);
						process.stdout.write(content.text);
					}
				}
			},
		},
	);

	process.stdout.write("\n");
	const text = chunks.join("");
	console.log(`stopReason: ${result.stopReason}`);
	console.log(`usage:     ${JSON.stringify(result.usage ?? {})}`);
	console.log(`cost:      ${billedCost ?? "not reported"}`);

	assert.ok(text.trim().length > 0, "expected a non-empty reply");
	assert.match(text.toUpperCase(), /PONG/, `expected PONG in reply, got: ${text.slice(0, 120)}`);
	console.log("\nOK");
} catch (error) {
	const message = error instanceof Error ? error.message : String(error);
	if (/failed to start|ENOENT|not authenticated|No models are currently available|AUTHENTICATION_FAILED/i.test(message)) {
		console.error(`SKIP: junie unavailable or not authenticated (${message})`);
		process.exitCode = 0;
	} else {
		console.error(`FAIL: ${message}`);
		process.exitCode = 1;
	}
} finally {
	if (sessionId && process.env.JUNIE_ACP_KEEP_SESSIONS !== "1") {
		await client.deleteSession(sessionId);
	}
	client.dispose();
}
