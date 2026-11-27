import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstat, mkdtemp, rm, rmdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { runAgyAgent } from "../extension/agy-runner.ts";
import type { AgentConfig } from "../extension/agents.ts";

const agentsDir = join(homedir(), ".gemini/config/agents");
const cwd = await mkdtemp("/tmp/pi-agy-integration-");
const sample: AgentConfig = {
	name: `agytest-${process.pid}-${Date.now()}`,
	description: "Integration test agent",
	tools: ["bash"],
	model: "gemini-3.8-flash-low",
	systemPrompt: "Follow the given task exactly. When asked for a shell command, use run_command with that command.",
	source: "user",
	filePath: "test.md",
	runner: "agy",
};
const badModel = { ...sample, name: `${sample.name}-bad-model`, model: "no-such-model" };

async function check(label: string, fn: () => unknown) {
	try {
		await fn();
		console.log(`PASS ${label}`);
	} catch (error) {
		console.log(`FAIL ${label}: ${error}`);
		process.exitCode = 1;
	}
}

function sleepPids(): number[] {
	try {
		return execFileSync("pgrep", ["-f", "^sleep 93"], { encoding: "utf8" }).trim().split("\n").map(Number);
	} catch (error) {
		if ((error as { status?: number }).status === 1) return [];
		throw error;
	}
}

function pidExists(pid: number): boolean {
	try { process.kill(pid, 0); return true; } catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
		throw error;
	}
}

async function waitFor(pred: () => boolean, deadline: number, message: string) {
	while (!pred()) {
		assert.ok(Date.now() < deadline, message);
		await delay(50);
	}
}

let removeAgentsDir = false;
try {
	try { await lstat(agentsDir); } catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		removeAgentsDir = true;
	}
	await check("A3 unknown agy model reports failed and not recognized", async () => {
		const result = await runAgyAgent(badModel, "Reply OK", { cwd, signal: AbortSignal.timeout(30_000) });
		assert.equal(result.status, "failed", JSON.stringify(result));
		assert.match(result.errorMessage ?? "", /not recognized/i, JSON.stringify(result));
	});
	await check("A4 abort terminates agy and its sleep 93 descendant within 8 seconds", async () => {
		assert.deepEqual(sleepPids(), [], "An unrelated sleep 93 already exists; refusing to touch it");
		const controller = new AbortController();
		let sawBash = false;
		let agyPid: number | undefined;
		const run = runAgyAgent(sample, "Run the shell command: sleep 93 ; then reply done", {
			cwd,
			signal: controller.signal,
			onSpawn: (pid) => { agyPid = pid; },
			onUpdate: (result) => {
				sawBash ||= result.messages.some((msg) => msg.role === "assistant" && msg.content.some(
					(part) => part.type === "toolCall" && (part.name === "bash" || part.name === "run_command"),
				));
			},
		});
		const endedEarly = run.then((result) => assert.fail(`agy ended before the test could abort: ${JSON.stringify(result)}`));
		const start = new AbortController();
		const waitForStart = async () => {
			const deadline = Date.now() + 60_000;
			while (!sawBash || sleepPids().length === 0) {
				assert.ok(Date.now() < deadline, "Did not observe both the toolCall and sleep 93");
				await delay(50, undefined, { signal: start.signal });
			}
		};
		try {
			await Promise.race([endedEarly, waitForStart()]);
			assert.ok(agyPid && pidExists(agyPid), "Expected a running agy pid");
			const deadline = Date.now() + 8_000;
			controller.abort();
			await waitFor(() => !pidExists(agyPid!) && sleepPids().length === 0, deadline, "agy or sleep 93 survived abort");
			const result = await run;
			assert.equal(result.status, "aborted", JSON.stringify(result));
		} finally {
			start.abort();
			controller.abort();
			try {
				for (const pid of sleepPids()) {
					try { process.kill(pid, "SIGKILL"); } catch (error) {
						if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
					}
				}
			} finally {
				await run;
			}
		}
	});
} finally {
	await check("integration test cleanup", async () => {
		try {
			await Promise.all([sample, badModel].map(({ name }) => rm(join(agentsDir, `pi-${name}.md`), { force: true })));
			if (removeAgentsDir) await rmdir(agentsDir).catch((error) => {
				if (error.code !== "ENOENT" && error.code !== "ENOTEMPTY") throw error;
			});
		} finally {
			await rm(cwd, { recursive: true, force: true });
		}
	});
}
