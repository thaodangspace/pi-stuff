/**
 * Unit tests for transcript -> ACP prompt conversion.
 *
 *   node --test test/transcript.test.ts
 *
 * No Junie process involved: these only assert what the provider sends.
 */

import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TranscriptContext } from "@earendil-works/pi-ai/compat";

import { attachReferencedImages, buildPrompt, extractImagePaths } from "../src/transcript.ts";

const PNG = "iVBORw0KGgoAAAANSUhEUg==";
const JPEG = "/9j/4AAQSkZJRg==";

function context(messages: unknown[]): TranscriptContext {
	return { messages } as unknown as TranscriptContext;
}

function imageBlocks(prompt: ReturnType<typeof buildPrompt>): Array<Record<string, unknown>> {
	return prompt.blocks.filter((block) => block.type === "image");
}

test("forwards images attached to a user message", () => {
	const prompt = buildPrompt(
		context([{ role: "user", content: [{ type: "text", text: "what is this" }, { type: "image", data: PNG, mimeType: "image/png" }] }]),
	);

	assert.equal(prompt.imageCount, 1);
	const images = imageBlocks(prompt);
	assert.equal(images.length, 1);
	assert.equal(images[0]?.data, PNG);
	assert.equal(images[0]?.mimeType, "image/png");
	assert.match(prompt.text, /attached to this prompt/);
});

test("forwards images returned by a tool result", () => {
	const prompt = buildPrompt(
		context([
			{ role: "user", content: "read /tmp/shot.png" },
			{ role: "assistant", content: [{ type: "text", text: "reading" }] },
			{
				role: "toolResult",
				toolCallId: "call-1",
				toolName: "read",
				isError: false,
				content: [{ type: "text", text: "Read image file [image/jpeg]" }, { type: "image", data: JPEG, mimeType: "image/jpeg" }],
			},
		]),
	);

	assert.equal(prompt.imageCount, 1);
	const images = imageBlocks(prompt);
	assert.equal(images.length, 1);
	assert.equal(images[0]?.data, JPEG);
	assert.equal(images[0]?.mimeType, "image/jpeg");
});

test("keeps only the newest images when over the limit", () => {
	const prompt = buildPrompt(
		context([
			{ role: "user", content: [{ type: "image", data: PNG, mimeType: "image/png" }] },
			{ role: "user", content: [{ type: "image", data: JPEG, mimeType: "image/jpeg" }] },
			{ role: "user", content: [{ type: "image", data: PNG, mimeType: "image/png" }] },
		]),
		{ imageLimit: 2 },
	);

	assert.equal(prompt.imageCount, 2);
	assert.deepEqual(
		imageBlocks(prompt).map((block) => block.mimeType),
		["image/jpeg", "image/png"],
	);
});

test("omits the attachment note when there are no images", () => {
	const prompt = buildPrompt(context([{ role: "user", content: "plain text only" }]));

	assert.equal(prompt.imageCount, 0);
	assert.equal(imageBlocks(prompt).length, 0);
	assert.doesNotMatch(prompt.text, /attached to this prompt/);
});

test("extractImagePaths finds bare, quoted and ~ paths", () => {
	assert.deepEqual(extractImagePaths("look at ./shot.png and /tmp/a.jpg please"), ["./shot.png", "/tmp/a.jpg"]);
	assert.deepEqual(extractImagePaths('open "my dir/b.webp" now'), ["my dir/b.webp"]);
	assert.deepEqual(extractImagePaths("check ~/Desktop/é.png."), ["~/Desktop/é.png"]);
	assert.deepEqual(extractImagePaths("no images in main.ts or readme.md"), []);
});

test("attaches an image the last user turn names by path", async () => {
	const dir = await mkdtemp(join(tmpdir(), "junie-attach-"));
	try {
		await writeFile(join(dir, "shot.png"), Buffer.from(PNG, "base64"));
		const prompt = buildPrompt(context([{ role: "user", content: "what is in ./shot.png?" }]));

		const result = await attachReferencedImages(prompt, { cwd: dir });

		assert.deepEqual(result.attached, [join(dir, "shot.png")]);
		assert.equal(result.prompt.imageCount, 1);
		const images = imageBlocks(result.prompt);
		assert.equal(images.length, 1);
		assert.equal(images[0]?.data, Buffer.from(PNG, "base64").toString("base64"));
		assert.equal(images[0]?.mimeType, "image/png");
		assert.match(result.prompt.text, /1 more image\(s\) attached/);
		assert.match(String((result.prompt.blocks[0] as { text?: string }).text), /1 more image\(s\) attached/);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("does not read referenced paths when the turn already has an image", async () => {
	const dir = await mkdtemp(join(tmpdir(), "junie-attach-"));
	try {
		await writeFile(join(dir, "shot.png"), Buffer.from(PNG, "base64"));
		const prompt = buildPrompt(
			context([
				{
					role: "user",
					content: [
						{ type: "text", text: "what is in ./shot.png?" },
						{ type: "image", data: PNG, mimeType: "image/png" },
					],
				},
			]),
		);

		const result = await attachReferencedImages(prompt, { cwd: dir });

		assert.deepEqual(result.attached, []);
		assert.equal(result.prompt.imageCount, 1);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("skips missing and oversized files", async () => {
	const dir = await mkdtemp(join(tmpdir(), "junie-attach-"));
	try {
		await writeFile(join(dir, "big.png"), Buffer.alloc(2048));
		const prompt = buildPrompt(context([{ role: "user", content: "see ./big.png, ./nope.png and note.md" }]));

		const result = await attachReferencedImages(prompt, { cwd: dir, maxBytes: 1024 });

		assert.deepEqual(result.attached, []);
		assert.equal(result.prompt.imageCount, 0);
		assert.deepEqual(
			result.skipped.map((entry) => entry.path).sort(),
			[join(dir, "big.png"), join(dir, "nope.png")].sort(),
		);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

const readTool = {
	name: "read",
	description: "Read a file",
	parameters: { type: "object", properties: { path: { type: "string" } } },
};

function systemWithTools(): unknown {
	return { role: "system", content: "SYS-PROMPT", toolsAdded: [readTool], timestamp: 0 };
}

test("advertises the transcript's current tools", () => {
	const prompt = buildPrompt(context([systemWithTools(), { role: "user", content: "open a.ts" }]));

	assert.match(prompt.text, /\[tools\]/);
	assert.match(prompt.text, /- read: Read a file/);
	assert.match(prompt.text, /calling functions when the task needs them/);
	assert.doesNotMatch(prompt.text, /You cannot read files/);
});

test("tools: false keeps the toolless prompt", () => {
	const prompt = buildPrompt(
		context([systemWithTools(), { role: "user", content: "open a.ts" }]),
		{ tools: false },
	);

	assert.doesNotMatch(prompt.text, /\[tools\]/);
	assert.match(prompt.text, /You cannot read files/);
});

test("replays the system prompt once, not once per message", () => {
	const prompt = buildPrompt(
		context([systemWithTools(), { role: "user", content: "hi" }, { role: "system", content: "MORE" }]),
	);

	assert.equal(prompt.text.split("SYS-PROMPT").length - 1, 1);
});

test("renders assistant tool calls and tool results as sections", () => {
	const prompt = buildPrompt(
		context([
			{ role: "user", content: "open a.ts" },
			{ role: "assistant", content: [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "a.ts" } }] },
			{ role: "toolResult", toolCallId: "c1", toolName: "read", isError: false, content: [{ type: "text", text: "hello" }] },
		]),
	);

	assert.match(prompt.text, /\[executed tool call: read\] \{"path":"a.ts"\}/);
	// A fresh Junie session re-issues calls it reads as proposals, so results are
	// labelled as already executed.
	assert.match(prompt.text, /\[tool result: read \(ok\) - pi already ran this call[^\]]*\]\nhello/);
});

test("native tools drop the prompt protocol and say who executes them", () => {
	const prompt = buildPrompt(context([systemWithTools(), { role: "user", content: "open a.ts" }]), {
		tools: false,
		native: true,
	});

	assert.doesNotMatch(prompt.text, /\[tools\]/);
	assert.doesNotMatch(prompt.text, /<tool_calls>/);
	assert.match(prompt.text, /pi executes them, never you/);
	assert.match(prompt.text, /call the matching function once and end your turn/);
	assert.deepEqual(prompt.toolNames, []);
});
