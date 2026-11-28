import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

function findPiPackageRoot(startPath: string): string | undefined {
	let dir = path.dirname(fs.realpathSync(startPath));
	for (;;) {
		let manifest: string | undefined;
		try {
			manifest = fs.readFileSync(path.join(dir, "package.json"), "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		if (manifest !== undefined && JSON.parse(manifest)?.name === "@earendil-works/pi-coding-agent") return dir;
		const parent = path.dirname(dir);
		if (parent === dir) return undefined;
		dir = parent;
	}
}

function sha256(file: string): string {
	return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

export function checkUpstream(baseDir: string, installedDir?: string): "same" | "changed" | "unknown" {
	try {
		if (installedDir === undefined) {
			const root = findPiPackageRoot(process.argv[1]);
			if (root === undefined) return "unknown";
			installedDir = path.join(root, "examples", "extensions", "subagent");
		}

		let changed = false;
		for (const file of ["index.ts", "agents.ts"]) {
			// Read both files even after a mismatch: an error takes precedence.
			if (sha256(path.join(baseDir, file)) !== sha256(path.join(installedDir, file))) changed = true;
		}
		return changed ? "changed" : "same";
	} catch {
		return "unknown";
	}
}
