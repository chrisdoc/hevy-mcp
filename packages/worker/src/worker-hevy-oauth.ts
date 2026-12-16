/// <reference types="@cloudflare/workers-types" />

import { z } from "zod";

/**
 * Client side of Hevy's OAuth 2.0 authorization code flow
 * (https://developers.hevy.com/authentication). The Worker is an OAuth
 * client of Hevy, and an OAuth server for MCP clients: its `/authorize`
 * page sends the user to Hevy, and `/oauth/callback` exchanges Hevy's code
 * for Hevy tokens that are stored, encrypted, in the MCP grant's props.
 */

export const HEVY_OAUTH_CALLBACK_PATH = "/oauth/callback";
const DEFAULT_HEVY_OAUTH_BASE_URL = "https://hevy.com";
const HEVY_OAUTH_AUTHORIZE_PATH = "/oauth/authorize";
const HEVY_OAUTH_TOKEN_PATH = "/api/token";

/** Hevy access tokens last one hour; the docs give no other value. */
const DEFAULT_HEVY_ACCESS_TOKEN_TTL_SECONDS = 60 * 60;
/**
 * Expire the MCP access token this long before the Hevy access token it
 * carries, so a client refreshes (and the Worker rotates the Hevy token)
 * before Hevy starts rejecting requests.
 */
const HEVY_ACCESS_TOKEN_EXPIRY_MARGIN_SECONDS = 120;
const MIN_MCP_ACCESS_TOKEN_TTL_SECONDS = 60;
/** Budget for one call to Hevy's token endpoint. */
const HEVY_TOKEN_REQUEST_TIMEOUT_MS = 10_000;

/** Bindings that turn on sign-in with Hevy OAuth instead of the API-key form. */
export interface HevyOAuthAppEnv {
	// Worker secrets from the Hevy OAuth app (https://developers.hevy.com/apps).
	HEVY_OAUTH_CLIENT_ID?: string;
	HEVY_OAUTH_CLIENT_SECRET?: string;
	// Trusted test-only override of https://hevy.com.
	HEVY_OAUTH_BASE_URL?: string;
}

export interface HevyOAuthApp {
	clientId: string;
	clientSecret: string;
	authorizeUrl: string;
	tokenUrl: string;
}

/**
 * Resolve the Hevy OAuth app from Worker bindings. `null` means it is not
 * configured (the Worker keeps the API-key form); `"config-error"` means it
 * is half-configured or has an unusable base URL, which must fail closed.
 */
export function resolveHevyOAuthApp(
	env: HevyOAuthAppEnv,
): HevyOAuthApp | null | "config-error" {
	const clientId = env.HEVY_OAUTH_CLIENT_ID?.trim() ?? "";
	const clientSecret = env.HEVY_OAUTH_CLIENT_SECRET?.trim() ?? "";
	if (!clientId && !clientSecret) return null;
	if (!clientId || !clientSecret) return "config-error";
	let base: URL;
	try {
		base = new URL(
			env.HEVY_OAUTH_BASE_URL?.trim() || DEFAULT_HEVY_OAUTH_BASE_URL,
		);
	} catch {
		return "config-error";
	}
	if (base.protocol !== "https:" && base.protocol !== "http:") {
		return "config-error";
	}
	return {
		clientId,
		clientSecret,
		authorizeUrl: new URL(HEVY_OAUTH_AUTHORIZE_PATH, base).href,
		tokenUrl: new URL(HEVY_OAUTH_TOKEN_PATH, base).href,
	};
}

/** The redirect URI registered with the Hevy OAuth app for this Worker. */
export function hevyOAuthRedirectUri(request: Request): string {
	return new URL(HEVY_OAUTH_CALLBACK_PATH, request.url).href;
}

export function buildHevyAuthorizeUrl(
	app: HevyOAuthApp,
	redirectUri: string,
	state: string,
): string {
	const url = new URL(app.authorizeUrl);
	url.searchParams.set("client_id", app.clientId);
	url.searchParams.set("redirect_uri", redirectUri);
	url.searchParams.set("state", state);
	return url.href;
}

/** Grant props for a user who connected through Hevy OAuth. */
export interface HevyOAuthGrantProps {
	hevyAuth: "oauth";
	hevyUserId: string;
	hevyAccessToken: string;
	hevyRefreshToken: string;
	/** Epoch milliseconds when `hevyAccessToken` stops working at Hevy. */
	hevyAccessTokenExpiresAt: number;
	[key: string]: unknown;
}

const hevyOAuthGrantPropsSchema = z.looseObject({
	hevyAuth: z.literal("oauth"),
	hevyUserId: z.string().min(1),
	hevyAccessToken: z.string().min(1),
	hevyRefreshToken: z.string().min(1),
	hevyAccessTokenExpiresAt: z.number(),
});

export function parseHevyOAuthGrantProps<T>(
	props: T,
): HevyOAuthGrantProps | null {
	const result = hevyOAuthGrantPropsSchema.safeParse(props);
	return result.success ? result.data : null;
}

/** MCP access-token lifetime that ends shortly before the Hevy token's. */
export function mcpAccessTokenTtlSeconds(
	props: Pick<HevyOAuthGrantProps, "hevyAccessTokenExpiresAt">,
	now = Date.now(),
): number {
	const remaining = Math.floor((props.hevyAccessTokenExpiresAt - now) / 1000);
	return Math.max(
		MIN_MCP_ACCESS_TOKEN_TTL_SECONDS,
		remaining - HEVY_ACCESS_TOKEN_EXPIRY_MARGIN_SECONDS,
	);
}

const tokenResponseSchema = z.object({
	access_token: z.string().min(1),
	refresh_token: z.string().min(1),
	expires_in: z.number().positive().optional(),
	user_id: z.string().min(1).optional(),
});

const tokenErrorSchema = z.looseObject({ error: z.string() });

/**
 * Why a Hevy token request failed. `rejected` is permanent (bad or used
 * code, revoked refresh token, wrong client credentials); `unavailable` is
 * transient (rate limit, outage, timeout); `invalid_response` means Hevy
 * answered 2xx with a body this Worker cannot use.
 */
export type HevyTokenFailureReason =
	| "rejected"
	| "unavailable"
	| "invalid_response";

export class HevyTokenError extends Error {
	readonly reason: HevyTokenFailureReason;
	readonly status: number | null;
	readonly retryAfter: string | null;
	/** Hevy's OAuth `error` code, never its description or any token. */
	readonly errorCode: string | null;

	constructor(
		reason: HevyTokenFailureReason,
		options: {
			status?: number | null;
			retryAfter?: string | null;
			errorCode?: string | null;
		} = {},
	) {
		super(`Hevy token request failed: ${reason}`);
		this.name = "HevyTokenError";
		this.reason = reason;
		this.status = options.status ?? null;
		this.retryAfter = options.retryAfter ?? null;
		this.errorCode = options.errorCode ?? null;
	}
}

export interface HevyTokenRequestOptions {
	fetch?: typeof globalThis.fetch;
	signal?: AbortSignal;
	now?: number;
}

interface HevyTokenGrant {
	accessToken: string;
	refreshToken: string;
	expiresAt: number;
	userId: string | undefined;
}

async function readTokenErrorCode(response: Response): Promise<string | null> {
	try {
		const parsed = tokenErrorSchema.safeParse(await response.json());
		return parsed.success && /^[a-z_]{1,64}$/.test(parsed.data.error)
			? parsed.data.error
			: null;
	} catch {
		return null;
	}
}

async function requestHevyToken(
	app: HevyOAuthApp,
	params: Record<string, string>,
	options: HevyTokenRequestOptions,
): Promise<HevyTokenGrant> {
	const fetchImplementation = options.fetch ?? globalThis.fetch;
	const timeout = AbortSignal.timeout(HEVY_TOKEN_REQUEST_TIMEOUT_MS);
	const signal = options.signal
		? AbortSignal.any([options.signal, timeout])
		: timeout;
	const body = new URLSearchParams({
		...params,
		client_id: app.clientId,
		client_secret: app.clientSecret,
	});
	let response: Response;
	try {
		response = await fetchImplementation(app.tokenUrl, {
			method: "POST",
			headers: {
				"content-type": "application/x-www-form-urlencoded",
				accept: "application/json",
			},
			body,
			redirect: "manual",
			signal,
		});
	} catch {
		throw new HevyTokenError("unavailable");
	}
	if (!response.ok) {
		const errorCode = await readTokenErrorCode(response);
		const permanent =
			response.status === 400 ||
			response.status === 401 ||
			response.status === 403;
		throw new HevyTokenError(permanent ? "rejected" : "unavailable", {
			status: response.status,
			retryAfter: response.headers.get("retry-after"),
			errorCode,
		});
	}
	let payload: unknown;
	try {
		payload = await response.json();
	} catch {
		throw new HevyTokenError("invalid_response", { status: response.status });
	}
	const parsed = tokenResponseSchema.safeParse(payload);
	if (!parsed.success) {
		throw new HevyTokenError("invalid_response", { status: response.status });
	}
	const expiresIn =
		parsed.data.expires_in ?? DEFAULT_HEVY_ACCESS_TOKEN_TTL_SECONDS;
	return {
		accessToken: parsed.data.access_token,
		refreshToken: parsed.data.refresh_token,
		expiresAt: (options.now ?? Date.now()) + expiresIn * 1000,
		userId: parsed.data.user_id,
	};
}

/** Exchange the code from Hevy's redirect for the user's Hevy tokens. */
export async function exchangeHevyAuthorizationCode(
	app: HevyOAuthApp,
	code: string,
	options: HevyTokenRequestOptions = {},
): Promise<HevyOAuthGrantProps> {
	const grant = await requestHevyToken(
		app,
		{ grant_type: "authorization_code", code },
		options,
	);
	if (!grant.userId) throw new HevyTokenError("invalid_response");
	return {
		hevyAuth: "oauth",
		hevyUserId: grant.userId,
		hevyAccessToken: grant.accessToken,
		hevyRefreshToken: grant.refreshToken,
		hevyAccessTokenExpiresAt: grant.expiresAt,
	};
}

/**
 * Rotate the grant's Hevy tokens. Each Hevy refresh token works once, so
 * the caller must persist the returned props before using the new token.
 */
export async function refreshHevyAccessToken(
	app: HevyOAuthApp,
	props: HevyOAuthGrantProps,
	options: HevyTokenRequestOptions = {},
): Promise<HevyOAuthGrantProps> {
	const grant = await requestHevyToken(
		app,
		{ grant_type: "refresh_token", refresh_token: props.hevyRefreshToken },
		options,
	);
	return {
		...props,
		hevyAccessToken: grant.accessToken,
		hevyRefreshToken: grant.refreshToken,
		hevyAccessTokenExpiresAt: grant.expiresAt,
	};
}

/** Log-safe fields for a Hevy token failure: no tokens, codes or secrets. */
export interface HevyTokenFailureDiagnostic {
	reason: HevyTokenFailureReason | "unexpected";
	status: number | null;
	hevyErrorCode: string | null;
}

export function hevyTokenFailureDiagnostic<T>(
	error: T,
): HevyTokenFailureDiagnostic {
	if (error instanceof HevyTokenError) {
		return {
			reason: error.reason,
			status: error.status,
			hevyErrorCode: error.errorCode,
		};
	}
	return { reason: "unexpected", status: null, hevyErrorCode: null };
}
