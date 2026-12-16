#!/usr/bin/env node
// Upload the Hevy OAuth app credentials to a deployed Worker as secrets.
//
// Run through `pnpm run worker:oauth-secrets:push`, which resolves the values
// from 1Password with varlock (packages/worker/.env.schema) and runs this
// script from packages/worker. The Worker name comes from
// CLOUDFLARE_WORKER_NAME, or the first argument.
//
// Secret values never appear in command-line arguments: they are written to
// a private temporary file that `cf workers secrets bulk-edit` reads, and the
// file is removed afterwards. This changes a live Worker.

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const SECRET_NAMES = ["HEVY_OAUTH_CLIENT_ID", "HEVY_OAUTH_CLIENT_SECRET"];

const workerName = (
	process.argv[2] ??
	process.env.CLOUDFLARE_WORKER_NAME ??
	""
).trim();
if (!workerName) {
	console.error(
		"Set CLOUDFLARE_WORKER_NAME or pass the Worker name as the first argument.",
	);
	process.exit(1);
}

const secrets = {};
for (const name of SECRET_NAMES) {
	const value = process.env[name]?.trim();
	if (!value) {
		console.error(`${name} is empty; run this script through varlock.`);
		process.exit(1);
	}
	secrets[name] = { type: "secret_text", text: value };
}

const directory = mkdtempSync(path.join(tmpdir(), "hevy-mcp-secrets-"));
const secretsFile = path.join(directory, "secrets.json");
try {
	writeFileSync(secretsFile, JSON.stringify(secrets), { mode: 0o600 });
	const result = spawnSync(
		"cf",
		[
			"workers",
			"secrets",
			"bulk-edit",
			"--worker",
			workerName,
			"--secrets",
			`@${secretsFile}`,
		],
		{ stdio: "inherit" },
	);
	if (result.error) throw result.error;
	if (result.status !== 0) process.exit(result.status ?? 1);
	console.log(`Updated ${SECRET_NAMES.join(", ")} on Worker ${workerName}.`);
} finally {
	rmSync(directory, { recursive: true, force: true });
}
