/// <reference types="@cloudflare/workers-types" />

import {
	type AuthRequest,
	AuthorizationError,
	CimdFetchError,
	OAuthProvider,
	type OAuthHelpers,
} from "@cloudflare/workers-oauth-provider";
import { z } from "zod";
import {
	createSafeErrorDiagnostic,
	formatSafeErrorLogMessage,
} from "@hevy-mcp/core";
import { DEFAULT_API_TIMEOUT_MS } from "@hevy-mcp/hevy-client";
import { executionOutcome, executionResponse } from "./execution-response.js";
import { CORS_ALLOWED_METHODS, response } from "./worker-http-helpers.js";

const MCP_PATH = "/mcp";
const AUTHORIZE_PATH = "/authorize";
const TOKEN_PATH = "/token";
const REGISTER_PATH = "/register";

/** One absolute budget shared by validation and MCP execution per Worker request. */
export const WORKER_INVOCATION_TIMEOUT_MS = DEFAULT_API_TIMEOUT_MS;

// OAuth token issuance is persisted in KV. A one-hour access token can cause
// clients to refresh several times per day, and every refresh writes both the
// grant and a new access token. Keep refresh tokens enabled for client UX, but
// make normal sessions long-lived enough to stay well below KV's free-plan
// write quota.
export const OAUTH_ACCESS_TOKEN_TTL_SECONDS = 7 * 24 * 60 * 60;
export const OAUTH_REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60;

/** Outcome of checking a Hevy API key against the upstream Hevy API. */
export type HevyApiKeyValidation = "valid" | "invalid";
type HevyOAuthValidation = HevyApiKeyValidation | "config-error";

const WORKER_CONFIGURATION_ERROR = "Worker configuration error";
const EXPIRED_OR_UNKNOWN_CLIENT_MESSAGE =
	"Unknown or expired OAuth client registration. Remove and re-add the " +
	"Hevy MCP connector in your client to re-register, then try again.";

/**
 * Hevy-specific behavior injected by the Worker entrypoint so this module
 * stays focused on the OAuth flow itself.
 */
export interface HevyOAuthDependencies<Env> {
	validateApiKey(
		apiKey: string,
		env: Env,
		signal?: AbortSignal,
		deadline?: number,
	): Promise<HevyOAuthValidation>;
	serveMcp(
		request: Request,
		env: Env,
		apiKey: string,
		deadline?: number,
	): Promise<Response>;
}

/** Grant props stored (encrypted) by the OAuth provider for each grant. */
export interface HevyGrantProps {
	hevyApiKey: string;
	[key: string]: unknown;
}

interface OAuthProviderEnv {
	OAUTH_PROVIDER: OAuthHelpers;
}

export interface HevyOAuthWorker<Env> {
	fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response>;
}

/**
 * Access tokens minted by the OAuth provider always have the shape
 * `userId:grantId:secret`. Hevy API keys never contain a colon, so a
 * bearer value matching this shape routes to the OAuth layer while
 * everything else keeps using the legacy direct-API-key path.
 */
export function hasOAuthAccessTokenFormat(token: string): boolean {
	return /^[^:]+:[^:]+:[^:]+$/.test(token);
}

function isString<T>(value: T): value is T & string {
	return z.string().safeParse(value).success;
}

async function deriveUserId(apiKey: string): Promise<string> {
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(apiKey),
	);
	return Array.from(new Uint8Array(digest))
		.map((byte) => byte.toString(16).padStart(2, "0"))
		.join("");
}

export function encodeAuthRequest(authRequest: AuthRequest): string {
	const bytes = new TextEncoder().encode(JSON.stringify(authRequest));
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary)
		.replaceAll("+", "-")
		.replaceAll("/", "_")
		.replace(/=+$/, "");
}

/**
 * Shape an authorization request must have before this Worker completes it.
 * PKCE with S256 is mandatory (the MCP authorization spec requires PKCE):
 * without a stored code challenge the provider would treat the grant as
 * non-PKCE and allow the authorization code to be redeemed without a
 * verifier. `parseAuthRequest` output (`state` always a string, possibly
 * empty) and round-tripped payloads both satisfy this schema; unknown
 * fields such as `resource` pass through untouched.
 */
const authRequestSchema = z.looseObject({
	responseType: z.literal("code"),
	clientId: z.string().min(1),
	redirectUri: z.string().min(1),
	scope: z.array(z.string()),
	state: z.string(),
	codeChallenge: z.string().min(1),
	codeChallengeMethod: z.literal("S256"),
	resource: z.string().optional(),
});

export function validateAuthRequest<T>(value: T): AuthRequest | null {
	const result = authRequestSchema.safeParse(value);
	return result.success ? result.data : null;
}

export function decodeAuthRequest(encoded: string): AuthRequest | null {
	let parsed: unknown;
	try {
		const base64 = encoded.replaceAll("-", "+").replaceAll("_", "/");
		const binary = atob(base64);
		const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
		parsed = JSON.parse(new TextDecoder().decode(bytes));
	} catch {
		return null;
	}
	return validateAuthRequest(parsed);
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

function htmlResponse(body: string, status = 200): Response {
	return new Response(body, { status, headers: HTML_RESPONSE_HEADERS });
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

function authorizeErrorResponse(message: string, status: number): Response {
	return htmlResponse(
		`<!doctype html><html lang="en"><head><meta charset="utf-8">` +
			`<title>Authorization error</title></head>` +
			`<body><p>${escapeHtml(message)}</p></body></html>`,
		status,
	);
}

interface ValidationFailure {
	message: string;
	status: number;
	readonly outcome: ReturnType<typeof executionOutcome>;
}

function validationFailure<T>(error: T, request: Request): ValidationFailure {
	const outcome = executionOutcome(error, request.signal.aborted ? 499 : 502);
	const executionOutcomeName = outcome.execution.outcome;
	return {
		message:
			executionOutcomeName === "deadline_exceeded"
				? "Request deadline exceeded"
				: executionOutcomeName === "cancelled" || request.signal.aborted
					? "Request cancelled"
					: "Unable to validate the Hevy API key",
		status: outcome.status,
		outcome,
	};
}

function renderValidationFailure<T>(
	error: T,
	request: Request,
	rerender: (message: string, status: number) => Response,
): Response {
	logOAuthValidationFailure("oauth-authorize-validation", error);
	const failure = validationFailure(error, request);
	return rerender(failure.message, failure.status);
}

function jsonValidationFailure<T>(error: T, request: Request): Response {
	logOAuthValidationFailure("oauth-mcp-validation", error);
	const failure = validationFailure(error, request);
	return executionResponse(error, failure.message, failure.outcome);
}

/** Settle "what did Hevy actually return" for a validation failure incident. */
function logOAuthValidationFailure<T>(context: string, error: T): void {
	const diagnostic = createSafeErrorDiagnostic(error);
	console.error({
		event: "worker.error",
		message: formatSafeErrorLogMessage(context, error, diagnostic),
		context,
		...diagnostic,
	});
}

function authorizeConfigErrorResponse(
	rerender: (message: string, status: number) => Response,
): Response {
	return rerender(WORKER_CONFIGURATION_ERROR, 500);
}

function jsonConfigErrorResponse(): Response {
	return executionResponse(
		new TypeError(WORKER_CONFIGURATION_ERROR),
		WORKER_CONFIGURATION_ERROR,
		500,
	);
}

type AuthorizeRejectionReason =
	| "invalid_client_id"
	| "missing_client_id"
	| "invalid_redirect_uri"
	| "invalid_resource"
	| "missing_response_type"
	| "unsupported_response_type"
	| "unauthorized_client"
	| "invalid_pkce"
	| "unconfigured_endpoint"
	| "cimd_fetch_failed"
	| "invalid_request"
	| "unexpected_error";

interface AuthorizeParseRejection {
	reason: AuthorizeRejectionReason;
	errorCode?: string;
	message: string;
}

function classifyAuthorizeParseError<T>(error: T): AuthorizeParseRejection {
	if (error instanceof CimdFetchError) {
		return {
			reason: "cimd_fetch_failed",
			message: "Invalid authorization request.",
		};
	}
	if (error instanceof AuthorizationError) {
		if (error.description === "Invalid client_id") {
			return {
				reason: "invalid_client_id",
				errorCode: error.code,
				message: EXPIRED_OR_UNKNOWN_CLIENT_MESSAGE,
			};
		}
		let reason: AuthorizeRejectionReason = "invalid_request";
		if (error.description === "client_id is required") {
			reason = "missing_client_id";
		} else if (error.description === "Invalid redirect URI") {
			reason = "invalid_redirect_uri";
		} else if (error.code === "invalid_target") {
			reason = "invalid_resource";
		} else if (error.description === "response_type is required") {
			reason = "missing_response_type";
		} else if (error.code === "unsupported_response_type") {
			reason = "unsupported_response_type";
		} else if (error.code === "unauthorized_client") {
			reason = "unauthorized_client";
		} else if (
			error.description.includes("PKCE") ||
			error.description.includes("code_challenge")
		) {
			reason = "invalid_pkce";
		} else if (error.description.includes("unconfigured endpoint")) {
			reason = "unconfigured_endpoint";
		}
		return {
			reason,
			errorCode: error.code,
			message: "Invalid authorization request.",
		};
	}
	return {
		reason: "unexpected_error",
		message: "Invalid authorization request.",
	};
}

interface OAuthAuthorizeRejectedLog {
	event: "worker.oauth_authorize_rejected";
	context: "oauth-authorize-parse" | "oauth-authorize-client-lookup";
	reason: AuthorizeRejectionReason;
	errorCode?: string;
}

function logOAuthAuthorizeRejection<T>(
	context: "oauth-authorize-parse" | "oauth-authorize-client-lookup",
	rejection: AuthorizeParseRejection,
	error?: T,
): void {
	const base: OAuthAuthorizeRejectedLog = {
		event: "worker.oauth_authorize_rejected",
		context,
		reason: rejection.reason,
	};
	if (rejection.errorCode) base.errorCode = rejection.errorCode;
	if (rejection.reason === "unexpected_error") {
		console.warn({ ...base, ...createSafeErrorDiagnostic(error) });
		return;
	}
	console.warn(base);
}

export async function handleAuthorizeGet(
	request: Request,
	helpers: OAuthHelpers,
): Promise<Response> {
	let parsedRequest: AuthRequest;
	try {
		parsedRequest = await helpers.parseAuthRequest(request);
	} catch (error) {
		const rejection = classifyAuthorizeParseError(error);
		logOAuthAuthorizeRejection("oauth-authorize-parse", rejection, error);
		return authorizeErrorResponse(rejection.message, 400);
	}
	const authRequest = validateAuthRequest(parsedRequest);
	if (!authRequest) {
		return authorizeErrorResponse(
			"Invalid authorization request. This server requires the " +
				"authorization code flow with PKCE (S256 code challenge).",
			400,
		);
	}
	const client = await helpers.lookupClient(authRequest.clientId);
	if (!client) {
		logOAuthAuthorizeRejection("oauth-authorize-client-lookup", {
			reason: "invalid_client_id",
			message: EXPIRED_OR_UNKNOWN_CLIENT_MESSAGE,
		});
		return authorizeErrorResponse(EXPIRED_OR_UNKNOWN_CLIENT_MESSAGE, 400);
	}
	return htmlResponse(
		renderAuthorizePage({
			clientName: client.clientName?.trim() || client.clientId,
			redirectUri: authRequest.redirectUri,
			encodedRequest: encodeAuthRequest(authRequest),
		}),
	);
}

export async function handleAuthorizePost<Env>(
	request: Request,
	env: Env,
	helpers: OAuthHelpers,
	dependencies: HevyOAuthDependencies<Env>,
): Promise<Response> {
	const deadline = Date.now() + WORKER_INVOCATION_TIMEOUT_MS;
	let form: FormData;
	try {
		form = await request.formData();
	} catch {
		return authorizeErrorResponse("Invalid form submission.", 400);
	}
	const encodedRequest = form.get("oauth_request");
	const authRequest = isString(encodedRequest)
		? decodeAuthRequest(encodedRequest)
		: null;
	if (!authRequest) {
		return authorizeErrorResponse("Invalid authorization request.", 400);
	}
	const client = await helpers.lookupClient(authRequest.clientId);
	if (!client) {
		logOAuthAuthorizeRejection("oauth-authorize-client-lookup", {
			reason: "invalid_client_id",
			message: EXPIRED_OR_UNKNOWN_CLIENT_MESSAGE,
		});
		return authorizeErrorResponse(EXPIRED_OR_UNKNOWN_CLIENT_MESSAGE, 400);
	}
	const clientName = client.clientName?.trim() || client.clientId;
	const rerender = (error: string, status: number): Response =>
		htmlResponse(
			renderAuthorizePage({
				clientName,
				redirectUri: authRequest.redirectUri,
				encodedRequest: encodedRequest as string,
				error,
			}),
			status,
		);

	const apiKeyEntry = form.get("hevy_api_key");
	const apiKey = isString(apiKeyEntry) ? apiKeyEntry.trim() : "";
	if (!apiKey) return rerender("Enter your Hevy API key.", 400);

	let validation: HevyOAuthValidation;
	try {
		validation = await dependencies.validateApiKey(
			apiKey,
			env,
			request.signal,
			deadline,
		);
	} catch (error) {
		return renderValidationFailure(error, request, rerender);
	}
	if (validation === "config-error") {
		return authorizeConfigErrorResponse(rerender);
	}
	if (validation === "invalid") {
		return rerender(
			"Hevy rejected this API key. Check the key and try again.",
			401,
		);
	}

	try {
		const props: HevyGrantProps = { hevyApiKey: apiKey };
		const { redirectTo } = await helpers.completeAuthorization({
			request: authRequest,
			userId: await deriveUserId(apiKey),
			metadata: {},
			scope: authRequest.scope,
			props,
		});
		return new Response(null, {
			status: 302,
			headers: { Location: redirectTo, "Cache-Control": "no-store" },
		});
	} catch (error) {
		const diagnostic = createSafeErrorDiagnostic(error);
		console.error({
			event: "worker.error",
			message: formatSafeErrorLogMessage(
				"oauth-complete-authorization",
				error,
				diagnostic,
			),
			context: "oauth-complete-authorization",
			...diagnostic,
		});
		return authorizeErrorResponse(
			"Authorization could not be completed. Please try again.",
			502,
		);
	}
}

function oauthUnauthorizedResponse(request: Request): Response {
	const url = new URL(request.url);
	const resourceMetadataUrl =
		`${url.origin}/.well-known/oauth-protected-resource` + url.pathname;
	return new Response("Unauthorized", {
		status: 401,
		headers: {
			"WWW-Authenticate":
				'Bearer error="invalid_token", ' +
				'error_description="The Hevy API key behind this grant is no ' +
				'longer valid", ' +
				`resource_metadata="${resourceMetadataUrl}"`,
		},
	});
}

async function handleAuthorizedMcpRequest<Env>(
	request: Request,
	env: Env,
	ctx: ExecutionContext,
	dependencies: HevyOAuthDependencies<Env>,
): Promise<Response> {
	if (new URL(request.url).pathname !== MCP_PATH) {
		return new Response("Not found", { status: 404 });
	}
	if (request.method !== "POST") {
		return response("Method not allowed", 405, null, {
			Allow: CORS_ALLOWED_METHODS,
		});
	}
	const deadline = Date.now() + WORKER_INVOCATION_TIMEOUT_MS;
	const props = (ctx as { props?: Partial<HevyGrantProps> } | null | undefined)
		?.props;
	const apiKey = isString(props?.hevyApiKey) ? props.hevyApiKey : null;
	if (!apiKey) return oauthUnauthorizedResponse(request);

	let validation: HevyOAuthValidation;
	try {
		validation = await dependencies.validateApiKey(
			apiKey,
			env,
			request.signal,
			deadline,
		);
	} catch (error) {
		return jsonValidationFailure(error, request);
	}
	if (validation === "config-error") {
		return jsonConfigErrorResponse();
	}
	if (validation === "invalid") return oauthUnauthorizedResponse(request);
	return dependencies.serveMcp(request, env, apiKey, deadline);
}

/**
 * Build the OAuth provider that fronts the Worker when an `OAUTH_KV`
 * namespace is bound. It implements OAuth 2.1 authorization code flow with
 * PKCE, CIMD client metadata with DCR fallback, and RFC 8414 / RFC 9728
 * discovery metadata for remote MCP clients including ChatGPT.
 */
export function createHevyOAuthProvider<Env extends object>(
	dependencies: HevyOAuthDependencies<Env>,
	resource = "https://mcp.hevy-mcp.dev/mcp",
): HevyOAuthWorker<Env> {
	const provider = new OAuthProvider({
		apiRoute: MCP_PATH,
		apiHandler: {
			fetch: (request: Request, env: Env, ctx: ExecutionContext) =>
				handleAuthorizedMcpRequest(request, env, ctx, dependencies),
		},
		defaultHandler: {
			fetch: async (request: Request, env: Env & OAuthProviderEnv) => {
				const url = new URL(request.url);
				if (url.pathname !== AUTHORIZE_PATH) {
					return new Response("Not found", { status: 404 });
				}
				if (request.method === "GET") {
					return handleAuthorizeGet(request, env.OAUTH_PROVIDER);
				}
				if (request.method === "POST") {
					return handleAuthorizePost(
						request,
						env,
						env.OAUTH_PROVIDER,
						dependencies,
					);
				}
				return new Response("Method not allowed", {
					status: 405,
					headers: { Allow: "GET, POST" },
				});
			},
		},
		authorizeEndpoint: AUTHORIZE_PATH,
		tokenEndpoint: TOKEN_PATH,
		clientRegistrationEndpoint: REGISTER_PATH,
		scopesSupported: ["mcp"],
		accessTokenTTL: OAUTH_ACCESS_TOKEN_TTL_SECONDS,
		refreshTokenTTL: OAUTH_REFRESH_TOKEN_TTL_SECONDS,
		clientIdMetadataDocumentEnabled: true,
		resourceMetadata: {
			resource,
			resource_name: "Hevy MCP Server",
		},
	});
	return provider satisfies HevyOAuthWorker<Env>;
}
