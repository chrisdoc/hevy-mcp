/// <reference types="@cloudflare/workers-types" />

import type { ConsentDescription } from "@cloudflare/workers-oauth-provider";
import { z } from "zod";

/** HTML pages and responses for the Worker's OAuth `/authorize` flow. */

export const AUTHORIZE_PATH = "/authorize";
export const WORKER_CONFIGURATION_ERROR = "Worker configuration error";

export function isString<T>(value: T): value is T & string {
	return z.string().safeParse(value).success;
}

function escapeHtml(value: string): string {
	return value
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");
}

interface HtmlResponseHeaders {
	readonly [key: string]: string;
}

const HTML_RESPONSE_HEADERS: HtmlResponseHeaders = {
	"Content-Type": "text/html; charset=utf-8",
	"Cache-Control": "no-store",
	"X-Frame-Options": "DENY",
	"Referrer-Policy": "no-referrer",
	// No form-action directive: Chrome applies it to the redirect that
	// follows the form submission, which would block the 302 back to the
	// OAuth client's redirect_uri (e.g. claude.ai) after approval.
	"Content-Security-Policy":
		"default-src 'none'; style-src 'unsafe-inline'; " +
		"frame-ancestors 'none'; base-uri 'none'",
};

export function htmlResponse(
	body: string,
	status = 200,
	extraHeaders?: Headers,
): Response {
	if (!extraHeaders) {
		return new Response(body, { status, headers: HTML_RESPONSE_HEADERS });
	}
	// Keep the provider's binding cookies; this page's own security headers win.
	const headers = new Headers(extraHeaders);
	for (const [name, value] of Object.entries(HTML_RESPONSE_HEADERS)) {
		headers.set(name, value);
	}
	return new Response(body, { status, headers });
}

export function redirectResponse(
	location: string,
	headers?: Headers,
): Response {
	const redirectHeaders = new Headers(headers);
	redirectHeaders.set("Location", location);
	redirectHeaders.set("Cache-Control", "no-store");
	return new Response(null, { status: 302, headers: redirectHeaders });
}

const AUTHORIZE_PAGE_STYLES = `
	:root { color-scheme: light dark; }
	body {
		font-family: system-ui, -apple-system, sans-serif;
		background: #f4f4f5; color: #18181b;
		display: flex; justify-content: center;
		margin: 0; padding: 2rem 1rem; min-height: 100vh;
		box-sizing: border-box;
	}
	main {
		background: #ffffff; border: 1px solid #e4e4e7; border-radius: 12px;
		padding: 2rem; max-width: 26rem; width: 100%;
		height: fit-content; box-sizing: border-box;
	}
	h1 { font-size: 1.25rem; margin: 0 0 1rem; }
	p { line-height: 1.5; margin: 0 0 1rem; }
	label { display: block; font-weight: 600; margin-bottom: 0.5rem; }
	input[type="password"] {
		width: 100%; box-sizing: border-box; font-size: 1rem;
		padding: 0.6rem 0.75rem; margin-bottom: 1rem;
		border: 1px solid #d4d4d8; border-radius: 8px;
		background: inherit; color: inherit;
	}
	button {
		width: 100%; font-size: 1rem; font-weight: 600;
		padding: 0.7rem; border: none; border-radius: 8px;
		background: #2563eb; color: #ffffff; cursor: pointer;
	}
	button.secondary {
		margin-top: 0.5rem; background: transparent; color: inherit;
		border: 1px solid #d4d4d8;
	}
	.warning {
		background: #fffbeb; border: 1px solid #fde68a; color: #92400e;
		border-radius: 8px; padding: 0.75rem; margin-bottom: 1rem;
	}
	.error {
		background: #fef2f2; border: 1px solid #fecaca; color: #b91c1c;
		border-radius: 8px; padding: 0.75rem; margin-bottom: 1rem;
	}
	.hint { font-size: 0.875rem; color: #52525b; }
	a { color: #2563eb; }
	@media (prefers-color-scheme: dark) {
		body { background: #18181b; color: #fafafa; }
		main { background: #27272a; border-color: #3f3f46; }
		input[type="password"] { border-color: #52525b; }
		.error { background: #450a0a; border-color: #7f1d1d; color: #fca5a5; }
		.warning { background: #451a03; border-color: #78350f; color: #fcd34d; }
		button.secondary { border-color: #52525b; }
		.hint { color: #a1a1aa; }
	}
`;

export interface AuthorizePageOptions {
	clientName: string;
	redirectUri: string;
	encodedRequest: string;
	error?: string;
}

function describeRedirectHost(redirectUri: string): string {
	try {
		return new URL(redirectUri).host || redirectUri;
	} catch {
		return redirectUri;
	}
}

export function renderAuthorizePage(options: AuthorizePageOptions): string {
	const clientName = escapeHtml(options.clientName);
	const redirectHost = escapeHtml(describeRedirectHost(options.redirectUri));
	const encodedRequest = escapeHtml(options.encodedRequest);
	const errorBanner = options.error
		? `<div class="error">${escapeHtml(options.error)}</div>`
		: "";
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Connect ${clientName} to Hevy</title>
<style>${AUTHORIZE_PAGE_STYLES}</style>
</head>
<body>
<main>
<h1>Connect to Hevy</h1>
<p>An app calling itself <strong>${clientName}</strong> is requesting access
to your Hevy account through the hevy-mcp server.</p>
<p>You will be redirected to <strong>${redirectHost}</strong>. Continue only
if you trust that site.</p>
${errorBanner}
<form method="post" action="${AUTHORIZE_PATH}">
<input type="hidden" name="oauth_request" value="${encodedRequest}">
<label for="hevy_api_key">Hevy API key</label>
<input type="password" id="hevy_api_key" name="hevy_api_key"
	autocomplete="off" required>
<button type="submit">Connect</button>
</form>
<p class="hint">Find your API key at
<a href="https://hevy.com/settings?developer" rel="noreferrer">
hevy.com/settings &rarr; Developer</a> (requires Hevy Pro). The key is
validated with Hevy and stored encrypted for this connection only. Rotating
the key in Hevy revokes access.</p>
</main>
</body>
</html>`;
}

export interface HevyConsentPageOptions {
	consent: Pick<
		ConsentDescription,
		"clientName" | "clientDomain" | "redirectHost" | "redirectIsLoopback"
	>;
	handle: string;
}

/**
 * Consent page shown before the user is sent to Hevy. MCP's confused-deputy
 * guidance requires per-client consent before the upstream redirect: every
 * MCP client reaches Hevy through this Worker's single Hevy OAuth app.
 */
export function renderHevyConsentPage(options: HevyConsentPageOptions): string {
	const clientName = escapeHtml(options.consent.clientName);
	const redirectHost = escapeHtml(options.consent.redirectHost);
	const publisher = options.consent.clientDomain
		? `<p>Published by <strong>${escapeHtml(options.consent.clientDomain)}</strong>.</p>`
		: "<p>This app registered itself; its name is not verified.</p>";
	const loopbackWarning = options.consent.redirectIsLoopback
		? `<div class="warning">This sends access to an app on your computer.
Continue only if you just started connecting from it.</div>`
		: "";
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Connect ${clientName} to Hevy</title>
<style>${AUTHORIZE_PAGE_STYLES}</style>
</head>
<body>
<main>
<h1>Connect to Hevy</h1>
<p>An app calling itself <strong>${clientName}</strong> is requesting access
to your Hevy account through the hevy-mcp server.</p>
${publisher}
<p>Access will be sent to <strong>${redirectHost}</strong>. Continue only if
you trust that site.</p>
${loopbackWarning}
<form method="post" action="${AUTHORIZE_PATH}">
<input type="hidden" name="handle" value="${escapeHtml(options.handle)}">
<button type="submit" name="decision" value="approve">Continue to Hevy</button>
<button type="submit" name="decision" value="deny" class="secondary">Cancel</button>
</form>
<p class="hint">You will sign in on hevy.com and choose whether to allow
access. Disconnect the app in Hevy at any time to revoke it.</p>
</main>
</body>
</html>`;
}

export const CONSENT_EXPIRED_MESSAGE =
	"This authorization page expired, was already used, or was opened in " +
	"another browser. Start connecting again from your MCP client.";

export function authorizeErrorResponse(
	message: string,
	status: number,
): Response {
	return htmlResponse(
		`<!doctype html><html lang="en"><head><meta charset="utf-8">` +
			`<title>Authorization error</title></head>` +
			`<body><p>${escapeHtml(message)}</p></body></html>`,
		status,
	);
}
