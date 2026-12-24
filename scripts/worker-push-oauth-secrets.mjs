#!/usr/bin/env node
// Upload the Hevy OAuth app credentials to a deployed Worker as secrets.
//
// Run through `pnpm run worker:oauth-secrets:push`, which resolves the values
// from 1Password with varlock (packages/worker/.env.schema) and runs this
// script from packages/worker. The Worker name comes from
// CLOUDFLARE_WORKER_NAME, or the first argument.
//
// Secret values never appear in command-line arguments: each request body
// reaches `cf workers secrets update` on stdin, the same way the production
// release workflow uploads them. This changes a live Worker.

import { spawnSync } from "node:child_process";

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

for (const name of SECRET_NAMES) {
	if (!process.env[name]?.trim()) {
		console.error(`${name} is empty; run this script through varlock.`);
		process.exit(1);
	}
}

for (const name of SECRET_NAMES) {
	const body = JSON.stringify({
		name,
		type: "secret_text",
		text: process.env[name].trim(),
	});
	const result = spawnSync(
		"cf",
		[
			"workers",
			"secrets",
			"update",
			name,
			"--worker",
			workerName,
			"--body",
			"@/dev/stdin",
		],
		{ input: body, stdio: ["pipe", "inherit", "inherit"] },
	);
	if (result.error) throw result.error;
	if (result.status !== 0) process.exit(result.status ?? 1);
}
console.log(`Updated ${SECRET_NAMES.join(", ")} on Worker ${workerName}.`);
