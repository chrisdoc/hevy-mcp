/// <reference types="@cloudflare/workers-types" />

import {
	type AuthRequest,
	AuthorizationError,
	CimdFetchError,
	type ConsentDescription,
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
import {
	HEVY_OAUTH_CALLBACK_PATH,
	type HevyOAuthAppEnv,
	parseHevyOAuthGrantProps,
	resolveHevyOAuthApp,
} from "./worker-hevy-oauth.js";
import {
	handleHevyAuthorizePost,
	handleHevyOAuthCallback,
	type HevyTokenFetchDependency,
	hevyTokenExchangeCallback,
} from "./worker-hevy-oauth-flow.js";
import {
	AUTHORIZE_PATH,
	authorizeErrorResponse,
	htmlResponse,
	isString,
	renderAuthorizePage,
	renderHevyConsentPage,
	WORKER_CONFIGURATION_ERROR,
} from "./worker-oauth-pages.js";

export {
	type AuthorizePageOptions,
	type HevyConsentPageOptions,
	renderAuthorizePage,
	renderHevyConsentPage,
} from "./worker-oauth-pages.js";
export {
	handleHevyAuthorizePost,
	handleHevyOAuthCallback,
	hevyTokenExchangeCallback,
} from "./worker-hevy-oauth-flow.js";

const MCP_PATH = "/mcp";
const TOKEN_PATH = "/token";
const REGISTER_PATH = "/register";

/** One absolute budget shared by validation and MCP execution per Worker request. */
export const WORKER_INVOCATION_TIMEOUT_MS = DEFAULT_API_TIMEOUT_MS;

// OAuth token issuance is persisted in KV. A one-hour access token can cause
// clients to refresh several times per day, and every refresh writes both the
// grant and a new access token. Keep refresh tokens enabled for client UX, but
// make normal sessions long-lived enough to stay well below KV's free-plan
// write quota. Grants backed by Hevy OAuth override the access-token TTL so it
// ends just before the one-hour Hevy access token it carries.
export const OAUTH_ACCESS_TOKEN_TTL_SECONDS = 7 * 24 * 60 * 60;
export const OAUTH_REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60;

/** Outcome of checking a Hevy API key against the upstream Hevy API. */
export type HevyApiKeyValidation = "valid" | "invalid";
type HevyOAuthValidation = HevyApiKeyValidation | "config-error";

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
		credential: HevyCredential,
		deadline?: number,
	): Promise<Response>;
	/** Fetch used for Hevy's token endpoint; defaults to the global fetch. */
	fetch?: HevyTokenFetchDependency["fetch"];
}

/** The Hevy credential an MCP request runs with. */
export type HevyCredential =
	| { kind: "api-key"; apiKey: string }
	| { kind: "oauth"; accessToken: string; userId: string };

/**
 * Grant props stored (encrypted) for a grant authorized with a Hevy API key
 * on the consent page. Grants authorized through Hevy OAuth store
 * `HevyOAuthGrantProps` instead.
 */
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

/** Parse, require PKCE, and confirm the client exists; or the error page. */
async function parseAuthorizeRequest(
	request: Request,
	helpers: OAuthHelpers,
): Promise<{ authRequest: AuthRequest; clientName: string } | Response> {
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
	return {
		authRequest,
		clientName: client.clientName?.trim() || client.clientId,
	};
}

export async function handleAuthorizeGet(
	request: Request,
	helpers: OAuthHelpers,
): Promise<Response> {
	const parsed = await parseAuthorizeRequest(request, helpers);
	if (parsed instanceof Response) return parsed;
	return htmlResponse(
		renderAuthorizePage({
			clientName: parsed.clientName,
			redirectUri: parsed.authRequest.redirectUri,
			encodedRequest: encodeAuthRequest(parsed.authRequest),
		}),
	);
}

/** GET /authorize with Hevy OAuth: the consent page before the redirect. */
export async function handleHevyAuthorizeGet(
	request: Request,
	helpers: OAuthHelpers,
): Promise<Response> {
	const parsed = await parseAuthorizeRequest(request, helpers);
	if (parsed instanceof Response) return parsed;
	let consent: ConsentDescription;
	try {
		consent = await helpers.describeConsent(parsed.authRequest);
	} catch (error) {
		const rejection = classifyAuthorizeParseError(error);
		logOAuthAuthorizeRejection(
			"oauth-authorize-client-lookup",
			rejection,
			error,
		);
		return authorizeErrorResponse(rejection.message, 400);
	}
	const transaction = await helpers.beginConsent(parsed.authRequest);
	return htmlResponse(
		renderHevyConsentPage({ consent, handle: transaction.handle }),
		200,
		transaction.headers,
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

function oauthUnauthorizedResponse(
	request: Request,
	description = "The Hevy API key behind this grant is no longer valid",
): Response {
	const url = new URL(request.url);
	const resourceMetadataUrl =
		`${url.origin}/.well-known/oauth-protected-resource` + url.pathname;
	return new Response("Unauthorized", {
		status: 401,
		headers: {
			"WWW-Authenticate":
				'Bearer error="invalid_token", ' +
				`error_description="${description}", ` +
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
	const oauthProps = parseHevyOAuthGrantProps(props);
	if (oauthProps) {
		// Hevy checks the token itself; the access-token TTL already ends
		// before it does, so this only catches clock skew or a stale token.
		if (oauthProps.hevyAccessTokenExpiresAt <= Date.now()) {
			return oauthUnauthorizedResponse(
				request,
				"The Hevy access token behind this grant expired",
			);
		}
		return dependencies.serveMcp(
			request,
			env,
			{
				kind: "oauth",
				accessToken: oauthProps.hevyAccessToken,
				userId: oauthProps.hevyUserId,
			},
			deadline,
		);
	}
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
	return dependencies.serveMcp(
		request,
		env,
		{ kind: "api-key", apiKey },
		deadline,
	);
}

/**
 * Build the OAuth provider that fronts the Worker when an `OAUTH_KV`
 * namespace is bound. It implements OAuth 2.1 authorization code flow with
 * PKCE, CIMD client metadata with DCR fallback, and RFC 8414 / RFC 9728
 * discovery metadata for remote MCP clients including ChatGPT.
 */
export function createHevyOAuthProvider<Env extends HevyOAuthAppEnv>(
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
				if (
					url.pathname !== AUTHORIZE_PATH &&
					url.pathname !== HEVY_OAUTH_CALLBACK_PATH
				) {
					return new Response("Not found", { status: 404 });
				}
				// With a Hevy OAuth app configured, users sign in on hevy.com;
				// without one, the consent page asks for a Hevy API key.
				const app = resolveHevyOAuthApp(env);
				if (app === "config-error") {
					logOAuthValidationFailure(
						"oauth-hevy-app-config",
						new TypeError("Hevy OAuth app is partially configured"),
					);
					return authorizeErrorResponse(WORKER_CONFIGURATION_ERROR, 500);
				}
				if (url.pathname === HEVY_OAUTH_CALLBACK_PATH) {
					if (!app) return new Response("Not found", { status: 404 });
					if (request.method !== "GET") {
						return new Response("Method not allowed", {
							status: 405,
							headers: { Allow: "GET" },
						});
					}
					return handleHevyOAuthCallback(
						request,
						app,
						env.OAUTH_PROVIDER,
						dependencies,
					);
				}
				if (request.method === "GET") {
					return app
						? handleHevyAuthorizeGet(request, env.OAUTH_PROVIDER)
						: handleAuthorizeGet(request, env.OAUTH_PROVIDER);
				}
				if (request.method === "POST" && app) {
					return handleHevyAuthorizePost(request, app, env.OAUTH_PROVIDER);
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
		tokenExchangeCallback: (options) =>
			hevyTokenExchangeCallback(options, dependencies),
		clientIdMetadataDocumentEnabled: true,
		resourceMetadata: {
			resource,
			resource_name: "Hevy MCP Server",
		},
	});
	return provider satisfies HevyOAuthWorker<Env>;
}
