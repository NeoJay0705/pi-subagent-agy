import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage, Message, Usage } from "@earendil-works/pi-ai";
import type { AgentConfig } from "./agents.ts";

const toolNames = new Map([
	["read", "read_file"],
	["bash", "run_command"],
	["edit", "edit_file"],
	["write", "write_file"],
]);
const shellTools = new Set(["grep", "find", "ls"]);
const validName = /^[A-Za-z0-9_-]+$/;

function mapTools(agent: AgentConfig): string[] {
	const tools = agent.tools ?? [...toolNames.keys()];
	const mapped = new Set<string>();
	for (const tool of tools) {
		const name = toolNames.get(tool);
		if (name) mapped.add(name);
		else if (!shellTools.has(tool)) throw new Error(`Unknown agy agent tool: ${JSON.stringify(tool)}`);
		else if (!tools.includes("bash")) throw new Error(`agy agent tool "${tool}" requires "bash"`);
	}
	return [...mapped];
}

export function validateAgyAgent(agent: AgentConfig): string | null {
	if (agent.source !== "user") return "The agy runner supports only user-scope agents";
	if (!agent.model?.trim()) return "The agy runner requires an explicit model";
	if (!validName.test(agent.name)) return "The agy agent name must match /^[A-Za-z0-9_-]+$/";
	try {
		mapTools(agent);
		return null;
	} catch (error) {
		return String((error as Error).message);
	}
}

export function buildAgyAgentFile(agent: AgentConfig): string {
	const name = `pi-${agent.name}`;
	const tools = mapTools(agent).map((tool) => JSON.stringify(tool)).join(", ");
	return `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(agent.description)}\ntools: [${tools}]\n---\n\n# ${name}\n\n${agent.systemPrompt}${agent.systemPrompt.endsWith("\n") ? "" : "\n"}`;
}

export async function writeAgyAgentFile(content: string, name: string, dir = join(homedir(), ".gemini/config/agents")) {
	if (!validName.test(name)) throw new Error("Invalid agy agent name");
	await mkdir(dir, { recursive: true });
	const file = join(dir, `pi-${name}.md`);
	const temp = `${file}.tmp-${process.pid}-${randomUUID()}`;
	await writeFile(temp, content, { encoding: "utf8", mode: 0o600, flag: "wx" }).catch(async (error) => {
		if (error.code !== "EEXIST") await unlink(temp).catch(() => {});
		throw error;
	});
	try {
		await rename(temp, file);
	} catch (error) {
		await unlink(temp).catch(() => {});
		throw error;
	}
}

interface AgyResult {
	agent: string;
	agentSource: AgentConfig["source"];
	task: string;
	status: "running" | "completed" | "failed" | "aborted";
	exitCode: number | null;
	messages: Message[];
	stderr: string;
	usage: { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number; contextTokens: number; turns: number };
	model?: string;
	stopReason?: string;
	errorMessage?: string;
	terminationSignal?: NodeJS.Signals;
	step?: number;
}

interface RunOptions {
	cwd: string;
	agentsDir?: string;
	step?: number;
	signal?: AbortSignal;
	onUpdate?: (result: AgyResult) => void;
	onSpawn?: (pid: number) => void;
}

interface AgyUsage {
	input_tokens?: number;
	output_tokens?: number;
	cache_read_tokens?: number;
	total_tokens?: number;
}

interface StreamEvent {
	event?: string;
	step_update?: {
		step_index: number;
		state: string;
		step_type: string;
		text_delta?: string;
		tool_name?: string;
		tool_info?: { name?: string; parameters?: unknown; output?: unknown };
		usage?: AgyUsage;
	};
	result?: { status: string; response?: string; error?: string };
}

function messageUsage(usage?: AgyUsage): Usage {
	return {
		input: usage?.input_tokens ?? 0,
		output: usage?.output_tokens ?? 0,
		cacheRead: usage?.cache_read_tokens ?? 0,
		cacheWrite: 0,
		totalTokens: usage?.total_tokens ?? 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function toolArguments(name: string, raw: unknown): [string, Record<string, unknown>] {
	if (typeof raw === "string") {
		try { raw = JSON.parse(raw); } catch { /* not a JSON object */ }
	}
	const params = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
	const path = params.path ?? params.Path ?? params.file_path ?? params.AbsolutePath ?? params.TargetFile;
	const pathArg = typeof path === "string" ? { path } : {};
	switch (name) {
		case "run_command": {
			const command = params.command ?? params.CommandLine;
			return ["bash", typeof command === "string" ? { command } : {}];
		}
		case "read_file": case "view_file": return ["read", pathArg];
		case "edit_file": case "replace_file_content": return ["edit", pathArg];
		case "write_file": case "write_to_file": return ["write", pathArg];
		default: return [name, params];
	}
}

interface ProcessIdentity {
	pid: number;
	ppid: number;
	startTime: string;
	state: string;
}

function readProcess(pid: number): ProcessIdentity | undefined {
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		// The parenthesized command (field 2) may itself contain spaces and parentheses.
		const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
		return { pid, state: fields[0], ppid: Number(fields[1]), startTime: fields[19] };
	} catch {
		return undefined; // A process can exit while /proc is being read.
	}
}

function snapshotTree(pid: number): ProcessIdentity[] {
	const root = readProcess(pid);
	if (!root) return [];
	const children = new Map<number, ProcessIdentity[]>();
	for (const entry of readdirSync("/proc")) {
		if (!/^\d+$/.test(entry)) continue;
		const child = readProcess(Number(entry));
		if (!child || child.pid === pid) continue;
		const siblings = children.get(child.ppid) ?? [];
		siblings.push(child);
		children.set(child.ppid, siblings);
	}
	const tree = [root];
	for (const parent of tree) tree.push(...(children.get(parent.pid) ?? []));
	return tree;
}

function isAlive(target: ProcessIdentity): boolean {
	const current = readProcess(target.pid);
	return !!current && current.startTime === target.startTime && current.state !== "Z" && current.state !== "X";
}

function signalProcess(target: ProcessIdentity, signal: NodeJS.Signals): void {
	if (!isAlive(target)) return;
	try { process.kill(target.pid, signal); } catch { /* The process may have exited. */ }
}

interface Outcome {
	code: number | null;
	signal: NodeJS.Signals | null;
	error?: Error;
}

export function createAgyEventProcessor(result: AgyResult, model: string, onUpdate?: RunOptions["onUpdate"]) {
	const textByStep = new Map<number, string>();
	const toolByStep = new Map<number, string>();
	let hasAssistantText = false;
	let resultStatus: string | undefined;
	const assistant = (content: AssistantMessage["content"], usage = messageUsage(), stopReason: AssistantMessage["stopReason"] = "stop") => {
		result.messages.push({ role: "assistant", content, usage, stopReason, api: "agy", provider: "agy", model, timestamp: Date.now() });
		onUpdate?.(result);
	};
	const processLine = (line: string) => {
		let event: StreamEvent | null;
		try { event = JSON.parse(line); } catch { return; }
		if (event?.event === "result" && event.result) {
			resultStatus = event.result.status;
			if (resultStatus === "ERROR") result.errorMessage = event.result.error;
			if (resultStatus === "SUCCESS" && !hasAssistantText && typeof event.result.response === "string") {
				hasAssistantText = true;
				assistant([{ type: "text", text: event.result.response }]);
			}
			return;
		}
		const update = event?.event === "step_update" ? event.step_update : undefined;
		if (!update) return;
		const { step_index: index, state, step_type: type, tool_info: info } = update;
		if (type === "agent_response") {
			const text = (textByStep.get(index) ?? "") + (update.text_delta ?? "");
			if (state !== "DONE") {
				textByStep.set(index, text);
				return;
			}
			textByStep.delete(index);
			const usage = messageUsage(update.usage);
			result.usage.input += usage.input;
			result.usage.output += usage.output;
			result.usage.cacheRead += usage.cacheRead;
			result.usage.contextTokens = usage.totalTokens;
			result.usage.turns++;
			if (text) {
				hasAssistantText = true;
				assistant([{ type: "text", text }], usage);
			} else {
				onUpdate?.(result);
			}
		} else if (type === "tool") {
			const rawName = info?.name ?? update.tool_name;
			const id = `agy-${index}`;
			if (state === "ACTIVE" && rawName && !toolByStep.has(index)) {
				const [name, args] = toolArguments(rawName, info?.parameters);
				toolByStep.set(index, name);
				assistant([{ type: "toolCall", id, name, arguments: args }], undefined, "toolUse");
			} else if (state === "DONE") {
				const name = toolByStep.get(index) ?? (rawName && toolArguments(rawName, undefined)[0]);
				if (!name) return;
				const output = info?.output;
				const text = typeof output === "string" ? output : JSON.stringify(output ?? "");
				result.messages.push({ role: "toolResult", toolCallId: id, toolName: name, content: [{ type: "text", text }], isError: false, timestamp: Date.now() });
				onUpdate?.(result);
			}
		}
	};
	return { processLine, get resultStatus() { return resultStatus; } };
}

export async function runAgyAgent(agent: AgentConfig, task: string, options: RunOptions): Promise<AgyResult> {
	const { cwd, agentsDir, step, signal, onUpdate, onSpawn } = options;
	const result: AgyResult = {
		agent: agent.name,
		agentSource: agent.source,
		task,
		status: "running",
		exitCode: null,
		messages: [],
		stderr: "",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
		model: agent.model,
		step,
	};
	const fail = (status: "failed" | "aborted", errorMessage: string): AgyResult => {
		result.status = status;
		result.errorMessage = errorMessage;
		return result;
	};
	if (signal?.aborted) return fail("aborted", "Subagent was aborted before starting");
	const validationError = validateAgyAgent(agent);
	const model = agent.model;
	if (validationError || !model) return fail("failed", validationError ?? "The agy runner requires an explicit model");
	try {
		await writeAgyAgentFile(buildAgyAgentFile(agent), agent.name, agentsDir);
	} catch (error) {
		return fail("failed", `Failed to write agy agent file: ${error}`);
	}
	if (signal?.aborted) return fail("aborted", "Subagent was aborted before starting");

	const events = createAgyEventProcessor(result, model, onUpdate);
	const { processLine } = events;
	let aborted = false;
	const outcome = await new Promise<Outcome>((resolve) => {
		let proc: ReturnType<typeof spawn>;
		try {
			proc = spawn("agy", ["-p", `Task: ${task}`, "--output-format", "stream-json", "--dangerously-skip-permissions", "--agent", `pi-${agent.name}`, "--model", model], {
				cwd, shell: false, stdio: ["ignore", "pipe", "pipe"],
			});
		} catch (error) {
			resolve({ code: null, signal: null, error: error instanceof Error ? error : new Error(String(error)) });
			return;
		}

		let buffer = "";
		let targets: ProcessIdentity[] = [];
		let killTimer: ReturnType<typeof setTimeout> | undefined;
		let closed: Outcome | undefined;
		const finish = (outcome: Outcome) => {
			clearTimeout(killTimer);
			signal?.removeEventListener("abort", abortProcess);
			resolve(outcome);
		};
		const abortProcess = () => {
			if (!proc.pid || closed || proc.exitCode !== null || proc.signalCode !== null) return;
			aborted = true;
			targets = snapshotTree(proc.pid);
			for (const target of targets) signalProcess(target, "SIGTERM");
			killTimer = setTimeout(() => {
				for (const target of targets) signalProcess(target, "SIGKILL");
				killTimer = undefined;
				if (closed) finish(closed);
			}, 5000);
		};
		proc.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
			const lines = chunk.split("\n");
			lines[0] = buffer + lines[0];
			buffer = lines.pop() ?? "";
			for (const line of lines) processLine(line);
		});
		proc.stderr?.setEncoding("utf8").on("data", (chunk: string) => { result.stderr += chunk; });
		proc.once("error", (error) => finish({ code: null, signal: null, error }));
		proc.once("close", (code, signal) => {
			if (buffer) processLine(buffer);
			closed = { code, signal };
			// The agy child can close before its descendants have exited.
			if (!killTimer || !targets.some(isAlive)) finish(closed);
		});
		if (signal?.aborted) abortProcess();
		else signal?.addEventListener("abort", abortProcess, { once: true });
		if (proc.pid) onSpawn?.(proc.pid);
		onUpdate?.(result);
	});

	result.exitCode = outcome.code;
	result.terminationSignal = outcome.signal ?? undefined;
	if (aborted) return fail("aborted", result.errorMessage || "Subagent was aborted");
	if (outcome.error) return fail("failed", `Failed to spawn agy: ${outcome.error.message}`);
	if (outcome.signal) return fail("failed", result.errorMessage || `agy terminated by signal ${outcome.signal}`);
	if (outcome.code !== 0) return fail("failed", result.errorMessage || result.stderr.trim() || `agy exited with code ${outcome.code}`);
	if (events.resultStatus !== "SUCCESS") return fail("failed", result.errorMessage || "agy did not report a successful result");
	result.status = "completed";
	return result;
}
