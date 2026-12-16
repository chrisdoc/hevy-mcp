/// <reference types="@cloudflare/workers-types" />

import {
	AuthorizationError,
	authorizationErrorRedirect,
	GrantType,
	OAuthError,
	type OAuthHelpers,
	type TokenExchangeCallbackOptions,
	type TokenExchangeCallbackResult,
} from "@cloudflare/workers-oauth-provider";
import {
	buildHevyAuthorizeUrl,
	exchangeHevyAuthorizationCode,
	type HevyOAuthApp,
	type HevyOAuthAppEnv,
	HevyTokenError,
	hevyOAuthRedirectUri,
	hevyTokenFailureDiagnostic,
	mcpAccessTokenTtlSeconds,
	parseHevyOAuthGrantProps,
	refreshHevyAccessToken,
	resolveHevyOAuthApp,
} from "./worker-hevy-oauth.js";
import {
	authorizeErrorResponse,
	CONSENT_EXPIRED_MESSAGE,
	isString,
	redirectResponse,
	WORKER_CONFIGURATION_ERROR,
} from "./worker-oauth-pages.js";

/**
 * Authorization server steps that sign users in through Hevy OAuth: the
 * redirect to hevy.com after consent, the `/oauth/callback` code exchange,
 * and Hevy token rotation on MCP refresh.
 */

/** Fetch used for Hevy's token endpoint; defaults to the global fetch. */
export interface HevyTokenFetchDependency {
	fetch?: typeof globalThis.fetch;
}

/**
 * POST /authorize with Hevy OAuth: the user approved (or cancelled) on the
 * consent page. Only after approval is the Hevy `state` created and the
 * browser sent to Hevy.
 */
export async function handleHevyAuthorizePost(
	request: Request,
	app: HevyOAuthApp,
	helpers: OAuthHelpers,
): Promise<Response> {
	let form: FormData;
	try {
		form = await request.formData();
	} catch {
		return authorizeErrorResponse("Invalid form submission.", 400);
	}
	const handleEntry = form.get("handle");
	const handle = isString(handleEntry) ? handleEntry : "";
	try {
		if (form.get("decision") !== "approve") {
			const denied = await helpers.denyConsent(request, handle);
			return redirectResponse(denied.redirectTo, denied.headers);
		}
		const approved = await helpers.approveConsent(request, handle);
		const upstream = await helpers.beginUpstream(approved.request, {
			headers: approved.headers,
		});
		return redirectResponse(
			buildHevyAuthorizeUrl(app, hevyOAuthRedirectUri(request), upstream.state),
			upstream.headers,
		);
	} catch (error) {
		if (error instanceof AuthorizationError) {
			return authorizeErrorResponse(CONSENT_EXPIRED_MESSAGE, 400);
		}
		throw error;
	}
}

function logHevyTokenFailure<T>(context: string, error: T): void {
	console.warn({
		event: "worker.oauth_hevy_token_failed",
		context,
		...hevyTokenFailureDiagnostic(error),
	});
}

/**
 * GET /oauth/callback: Hevy redirected back. Exchange its code for Hevy
 * tokens and finish the MCP client's authorization with them as props.
 */
export async function handleHevyOAuthCallback(
	request: Request,
	app: HevyOAuthApp,
	helpers: OAuthHelpers,
	dependencies: HevyTokenFetchDependency,
): Promise<Response> {
	let resumed: Awaited<ReturnType<OAuthHelpers["finishUpstream"]>>;
	try {
		resumed = await helpers.finishUpstream(request);
	} catch (error) {
		if (error instanceof AuthorizationError) {
			return authorizeErrorResponse(CONSENT_EXPIRED_MESSAGE, 400);
		}
		throw error;
	}
	const params = new URL(request.url).searchParams;
	if (params.get("error")) {
		return redirectResponse(
			authorizationErrorRedirect(resumed.request, "access_denied"),
			resumed.headers,
		);
	}
	const code = params.get("code");
	if (!code) {
		return redirectResponse(
			authorizationErrorRedirect(
				resumed.request,
				"server_error",
				"Hevy returned no authorization code",
			),
			resumed.headers,
		);
	}
	let props: Awaited<ReturnType<typeof exchangeHevyAuthorizationCode>>;
	try {
		props = await exchangeHevyAuthorizationCode(app, code, {
			fetch: dependencies.fetch,
			signal: request.signal,
		});
	} catch (error) {
		logHevyTokenFailure("oauth-hevy-code-exchange", error);
		const transient =
			error instanceof HevyTokenError && error.reason === "unavailable";
		return redirectResponse(
			authorizationErrorRedirect(
				resumed.request,
				transient ? "temporarily_unavailable" : "server_error",
				transient
					? "Hevy is unavailable; try connecting again"
					: "Hevy did not accept the authorization",
			),
			resumed.headers,
		);
	}
	const { redirectTo } = await helpers.completeAuthorization({
		request: resumed.request,
		userId: props.hevyUserId,
		metadata: {},
		scope: resumed.request.scope,
		props,
	});
	return redirectResponse(redirectTo, resumed.headers);
}

/**
 * Keep the MCP access token in step with the Hevy token it carries: at code
 * exchange, expire it just before Hevy's; on refresh, rotate the Hevy tokens
 * and persist them in the grant before handing out the new access token.
 * API-key grants keep the provider's defaults.
 */
export async function hevyTokenExchangeCallback<Env extends HevyOAuthAppEnv>(
	options: Pick<
		TokenExchangeCallbackOptions<Env>,
		"grantType" | "props" | "env"
	>,
	dependencies: HevyTokenFetchDependency,
): Promise<TokenExchangeCallbackResult | undefined> {
	const props = parseHevyOAuthGrantProps(options.props);
	if (!props) return undefined;
	if (options.grantType === GrantType.AUTHORIZATION_CODE) {
		return { accessTokenTTL: mcpAccessTokenTtlSeconds(props) };
	}
	if (options.grantType !== GrantType.REFRESH_TOKEN) return undefined;
	const app = resolveHevyOAuthApp(options.env);
	if (!app || app === "config-error") {
		throw new OAuthError("server_error", {
			description: WORKER_CONFIGURATION_ERROR,
			statusCode: 500,
		});
	}
	try {
		const newProps = await refreshHevyAccessToken(app, props, {
			fetch: dependencies.fetch,
		});
		return { newProps, accessTokenTTL: mcpAccessTokenTtlSeconds(newProps) };
	} catch (error) {
		logHevyTokenFailure("oauth-hevy-refresh", error);
		if (error instanceof HevyTokenError && error.reason === "rejected") {
			// The user disconnected the app in Hevy, or the refresh token is
			// gone. invalid_grant revokes this grant so the client reconnects.
			throw new OAuthError("invalid_grant", {
				description: "Hevy access was revoked or expired; reconnect to Hevy",
			});
		}
		throw new OAuthError("temporarily_unavailable", {
			description: "Hevy is unavailable; try again later",
			statusCode: 503,
			headers: {
				"Retry-After":
					(error instanceof HevyTokenError ? error.retryAfter : null) ?? "30",
			},
		});
	}
}
