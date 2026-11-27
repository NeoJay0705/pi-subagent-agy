import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildAgyAgentFile, createAgyEventProcessor, validateAgyAgent, writeAgyAgentFile } from "../extension/agy-runner.ts";
import type { AgentConfig } from "../extension/agents.ts";

const sample: AgentConfig = {
	name: "sample",
	description: 'Sample: a "quoted" description',
	tools: ["read", "bash", "edit", "write", "grep", "find", "ls"],
	model: "gemini-3.8-flash-low",
	systemPrompt: "Line1\nLine2",
	source: "user",
	filePath: "sample.md",
	runner: "agy",
};
const expected = String.raw`---
name: "pi-sample"
description: "Sample: a \"quoted\" description"
tools: ["read_file", "run_command", "edit_file", "write_file"]
---

# pi-sample

Line1
Line2
`;

async function check(label: string, fn: () => unknown) {
	try {
		await fn();
		console.log(`PASS ${label}`);
	} catch (error) {
		console.log(`FAIL ${label}: ${error}`);
		process.exitCode = 1;
	}
}

await check("A2 generated agent file matches exact content", () => assert.equal(buildAgyAgentFile(sample), expected));
await check("A2 atomic write replaces the file without leaving temp files", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pi-agy-unit-"));
	try {
		await writeAgyAgentFile("previous", sample.name, dir);
		await writeAgyAgentFile(buildAgyAgentFile(sample), sample.name, dir);
		assert.equal(await readFile(join(dir, "pi-sample.md"), "utf8"), expected);
		assert.deepEqual(await readdir(dir), ["pi-sample.md"]);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
await check("A3 rejects project-scope agents", () =>
	assert.match(validateAgyAgent({ ...sample, source: "project" }) ?? "", /only user-scope/i));
await check("A3 rejects a missing model", () =>
	assert.match(validateAgyAgent({ ...sample, model: undefined }) ?? "", /requires an explicit model/i));
await check("A3 rejects grep without bash", () =>
	assert.match(validateAgyAgent({ ...sample, tools: ["read", "grep"] }) ?? "", /grep.*requires.*bash/i));
await check("A3 rejects an unknown tool", () =>
	assert.match(validateAgyAgent({ ...sample, tools: ["read", "fake_tool"] }) ?? "", /unknown.*fake_tool/i));
await check("A3 accepts a valid agent", () => assert.equal(validateAgyAgent(sample), null));
await check("rejects an unsafe agent name", () =>
	assert.match(validateAgyAgent({ ...sample, name: "../sample" }) ?? "", /name must match/i));
await check("maps default tools and deduplicates repeated tools", () => {
	assert.equal(buildAgyAgentFile({ ...sample, tools: undefined }), expected);
	assert.equal(buildAgyAgentFile({ ...sample, tools: [...sample.tools!, "read", "bash"] }), expected);
});
await check("counts thinking-only usage without adding an assistant text message", () => {
	const result: Parameters<typeof createAgyEventProcessor>[0] = {
		agent: sample.name,
		agentSource: sample.source,
		task: "Read a.txt",
		status: "running",
		exitCode: null,
		messages: [],
		stderr: "",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
	};
	const events = createAgyEventProcessor(result, sample.model!);
	const ndjson = String.raw`{"event":"step_update","step_update":{"step_index":1,"state":"DONE","step_type":"agent_response","usage":{"input_tokens":1816,"output_tokens":180,"thinking_tokens":144,"cache_read_tokens":0,"total_tokens":1996}}}
{"event":"step_update","step_update":{"step_index":4,"state":"ACTIVE","step_type":"tool","tool_name":"read_file","tool_info":{"name":"read_file","parameters":{"Path":"/tmp/agytest/a.txt"}}}}
{"event":"step_update","step_update":{"step_index":4,"state":"DONE","step_type":"tool","tool_name":"read_file","tool_info":{"name":"read_file","parameters":{"Path":"/tmp/agytest/a.txt"},"output":"1 lines, 6 bytes"}}}
{"event":"step_update","step_update":{"step_index":5,"state":"DONE","step_type":"agent_response","text_delta":"hello\n","usage":{"input_tokens":2228,"output_tokens":38,"thinking_tokens":37,"cache_read_tokens":0,"total_tokens":2266}}}
{"event":"result","result":{"status":"SUCCESS","response":"hello\n"}}`;
	const [thinking, ...rest] = ndjson.split("\n");
	events.processLine(thinking);
	assert.equal(result.usage.contextTokens, 1996);
	assert.equal(result.messages.length, 0);
	for (const line of rest) events.processLine(line);
	assert.equal(events.resultStatus, "SUCCESS");
	assert.equal(result.usage.input, 1816 + 2228);
	assert.equal(result.usage.output, 180 + 38);
	assert.equal(result.usage.cacheRead, 0);
	assert.equal(result.usage.contextTokens, 2266);
	assert.equal(result.usage.turns, 2);
	assert.equal(result.messages.length, 3);
	const [toolCall, toolResult, assistant] = result.messages;
	assert.equal(toolCall.role, "assistant");
	assert.deepEqual(toolCall.content, [{ type: "toolCall", id: "agy-4", name: "read", arguments: { path: "/tmp/agytest/a.txt" } }]);
	assert.equal(toolResult.role, "toolResult");
	assert.equal(toolResult.toolCallId, "agy-4");
	assert.equal(toolResult.toolName, "read");
	assert.deepEqual(toolResult.content, [{ type: "text", text: "1 lines, 6 bytes" }]);
	assert.equal(assistant.role, "assistant");
	assert.deepEqual(assistant.content, [{ type: "text", text: "hello\n" }]);
});
