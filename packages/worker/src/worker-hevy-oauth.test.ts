import { describe, expect, it, vi } from "vitest";
import {
	buildHevyAuthorizeUrl,
	exchangeHevyAuthorizationCode,
	type HevyOAuthApp,
	type HevyOAuthGrantProps,
	HevyTokenError,
	hevyTokenFailureDiagnostic,
	mcpAccessTokenTtlSeconds,
	parseHevyOAuthGrantProps,
	refreshHevyAccessToken,
	resolveHevyOAuthApp,
} from "./worker-hevy-oauth.js";

const app: HevyOAuthApp = {
	clientId: "client-id",
	clientSecret: "client-secret",
	authorizeUrl: "https://hevy.com/oauth/authorize",
	tokenUrl: "https://hevy.com/api/token",
};

function formBody(init: RequestInit | undefined): URLSearchParams {
	return init?.body instanceof URLSearchParams
		? init.body
		: new URLSearchParams();
}

type TokenEndpointBody = Readonly<Record<string, string | number | null>>;

function jsonResponse(body: TokenEndpointBody, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

describe("resolveHevyOAuthApp", () => {
	it("is off when neither credential is bound", () => {
		expect(resolveHevyOAuthApp({})).toBeNull();
		expect(
			resolveHevyOAuthApp({
				HEVY_OAUTH_CLIENT_ID: " ",
				HEVY_OAUTH_CLIENT_SECRET: "",
			}),
		).toBeNull();
	});

	it("uses hevy.com endpoints by default", () => {
		expect(
			resolveHevyOAuthApp({
				HEVY_OAUTH_CLIENT_ID: "id",
				HEVY_OAUTH_CLIENT_SECRET: "secret",
			}),
		).toEqual({
			clientId: "id",
			clientSecret: "secret",
			authorizeUrl: "https://hevy.com/oauth/authorize",
			tokenUrl: "https://hevy.com/api/token",
		});
	});

	it.each([
		[{ HEVY_OAUTH_CLIENT_ID: "id" }],
		[{ HEVY_OAUTH_CLIENT_SECRET: "secret" }],
		[
			{
				HEVY_OAUTH_CLIENT_ID: "id",
				HEVY_OAUTH_CLIENT_SECRET: "secret",
				HEVY_OAUTH_BASE_URL: "not a url",
			},
		],
		[
			{
				HEVY_OAUTH_CLIENT_ID: "id",
				HEVY_OAUTH_CLIENT_SECRET: "secret",
				HEVY_OAUTH_BASE_URL: "ftp://hevy.example",
			},
		],
	])("fails closed for partial or unusable configuration %#", (env) => {
		expect(resolveHevyOAuthApp(env)).toBe("config-error");
	});
});

describe("buildHevyAuthorizeUrl", () => {
	it("sends client_id, redirect_uri and state but never the secret", () => {
		const url = new URL(
			buildHevyAuthorizeUrl(app, "https://worker.example/oauth/callback", "s1"),
		);
		expect(Object.fromEntries(url.searchParams)).toEqual({
			client_id: "client-id",
			redirect_uri: "https://worker.example/oauth/callback",
			state: "s1",
		});
	});
});

describe("Hevy token requests", () => {
	it("exchanges a code with form-encoded client credentials", async () => {
		const fetch = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
			expect(init?.method).toBe("POST");
			expect(Object.fromEntries(formBody(init))).toEqual({
				grant_type: "authorization_code",
				code: "code-1",
				client_id: "client-id",
				client_secret: "client-secret",
			});
			return Promise.resolve(
				jsonResponse({
					access_token: "access",
					refresh_token: "refresh",
					expires_in: 3600,
					user_id: "user-1",
					username: "lifter",
					profile_pic: null,
				}),
			);
		});
		await expect(
			exchangeHevyAuthorizationCode(app, "code-1", { fetch, now: 1_000 }),
		).resolves.toEqual({
			hevyAuth: "oauth",
			hevyUserId: "user-1",
			hevyAccessToken: "access",
			hevyRefreshToken: "refresh",
			hevyAccessTokenExpiresAt: 1_000 + 3_600_000,
		});
	});

	it("requires user_id from the code exchange", async () => {
		const fetch = vi.fn(() =>
			Promise.resolve(jsonResponse({ access_token: "a", refresh_token: "r" })),
		);
		await expect(
			exchangeHevyAuthorizationCode(app, "code", { fetch }),
		).rejects.toMatchObject({ reason: "invalid_response" });
	});

	it("rotates both tokens on refresh and keeps the user", async () => {
		const props: HevyOAuthGrantProps = {
			hevyAuth: "oauth",
			hevyUserId: "user-1",
			hevyAccessToken: "old-access",
			hevyRefreshToken: "old-refresh",
			hevyAccessTokenExpiresAt: 0,
		};
		const fetch = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
			const body = formBody(init);
			expect(body.get("grant_type")).toBe("refresh_token");
			expect(body.get("refresh_token")).toBe("old-refresh");
			return Promise.resolve(
				jsonResponse({
					access_token: "new-access",
					refresh_token: "new-refresh",
				}),
			);
		});
		await expect(
			refreshHevyAccessToken(app, props, { fetch, now: 0 }),
		).resolves.toEqual({
			...props,
			hevyAccessToken: "new-access",
			hevyRefreshToken: "new-refresh",
			hevyAccessTokenExpiresAt: 3_600_000,
		});
	});

	it.each([
		[400, "rejected"],
		[401, "rejected"],
		[429, "unavailable"],
		[500, "unavailable"],
	] as const)("classifies HTTP %i as %s", async (status, reason) => {
		const fetch = vi.fn(() =>
			Promise.resolve(
				jsonResponse(
					{ error: "invalid_grant", error_description: "secret-ish" },
					status,
				),
			),
		);
		const error = await exchangeHevyAuthorizationCode(app, "code", {
			fetch,
		}).catch((cause: unknown) => cause);
		expect(error).toBeInstanceOf(HevyTokenError);
		expect(hevyTokenFailureDiagnostic(error)).toEqual({
			reason,
			status,
			hevyErrorCode: "invalid_grant",
		});
		expect(JSON.stringify(hevyTokenFailureDiagnostic(error))).not.toContain(
			"secret-ish",
		);
	});

	it("treats network failures as unavailable", async () => {
		const fetch = vi.fn(() => Promise.reject(new TypeError("fetch failed")));
		await expect(
			exchangeHevyAuthorizationCode(app, "code", { fetch }),
		).rejects.toMatchObject({ reason: "unavailable" });
	});
});

describe("grant props and token lifetime", () => {
	it("recognizes only complete Hevy OAuth props", () => {
		expect(parseHevyOAuthGrantProps({ hevyApiKey: "key" })).toBeNull();
		expect(
			parseHevyOAuthGrantProps({ hevyAuth: "oauth", hevyAccessToken: "a" }),
		).toBeNull();
	});

	it("ends the MCP token two minutes before the Hevy token, at least one minute", () => {
		expect(
			mcpAccessTokenTtlSeconds({ hevyAccessTokenExpiresAt: 3_600_000 }, 0),
		).toBe(3480);
		expect(
			mcpAccessTokenTtlSeconds({ hevyAccessTokenExpiresAt: 30_000 }, 0),
		).toBe(60);
	});
});
