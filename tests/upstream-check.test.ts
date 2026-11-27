import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkUpstream } from "../extension/upstream-check.ts";

function check(label: string, run: () => void): void {
	try {
		run();
		console.log(`PASS ${label}`);
	} catch (error) {
		console.log(`FAIL ${label}: ${error}`);
		process.exitCode = 1;
	}
}

const tmp = mkdtempSync("/tmp/pi-upstream-check-");
try {
	const base = join(tmp, "base");
	const installed = join(tmp, "installed");
	for (const dir of [base, installed]) {
		mkdirSync(dir);
		writeFileSync(join(dir, "index.ts"), "a");
		writeFileSync(join(dir, "agents.ts"), "b");
	}
	check("same: identical files", () => assert.equal(checkUpstream(base, installed), "same"));
	check("changed: one byte differs in agents.ts", () => {
		writeFileSync(join(installed, "agents.ts"), "c");
		assert.equal(checkUpstream(base, installed), "changed");
	});
	check("unknown: missing installed directory", () => {
		assert.equal(checkUpstream(base, join(tmp, "missing")), "unknown");
	});
	check("unknown: missing file takes precedence over a mismatch", () => {
		writeFileSync(join(installed, "index.ts"), "z");
		rmSync(join(installed, "agents.ts"));
		assert.equal(checkUpstream(base, installed), "unknown");
	});
	check("default: real pi CLI resolves to the installed matching example", () => {
		const argv1 = process.argv[1];
		try {
			// Plain node starts this test, not pi. Simulate pi's entry path via its npm bin link.
			process.argv[1] = join(dirname(process.execPath), "pi");
			const repoBase = fileURLToPath(new URL("../upstream-base/", import.meta.url));
			assert.equal(checkUpstream(repoBase), "same");
		} finally {
			process.argv[1] = argv1;
		}
	});
} finally {
	rmSync(tmp, { recursive: true, force: true });
}
