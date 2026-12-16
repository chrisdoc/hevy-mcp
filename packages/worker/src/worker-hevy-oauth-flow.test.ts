import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createWorkerFetchHandler } from "./worker.js";
import { resetMemoryValidationCacheForTests } from "./validation-cache.js";
import { jsonPostRequest } from "./test-fixtures/mcp.js";
import {
	createMemoryKV,
	createMockClient,
	createPkcePair,
	createTestExecutionContext,
	initializeBody,
	mcpHeaders,
	OAUTH_RESOURCE,
	registerRequest,
	tokenPostRequest,
} from "./test-fixtures/oauth.js";

let testExecutionContext = createTestExecutionContext();

beforeEach(() => {
	testExecutionContext = createTestExecutionContext();
	vi.stubGlobal("Cloudflare", {
		compatibilityFlags: { global_fetch_strictly_public: true },
	});
});

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	resetMemoryValidationCacheForTests();
});

describe("OAuth-enabled Worker with a Hevy OAuth app", () => {
	const redirectUri = "https://claude.ai/api/mcp/auth_callback";
	const hevyTokenUrl = "https://hevy.example/api/token";

	interface HevyTokenCall {
		grantType: string | null;
		code: string | null;
		refreshToken: string | null;
		clientId: string | null;
		clientSecret: string | null;
	}

	function createHevyOAuthHarness(
		tokenResponses: Array<() => Response>,
		requestClients: Array<{ credential: string; kind: string | undefined }>,
	) {
		const tokenCalls: HevyTokenCall[] = [];
		const fetchHevyToken = vi.fn(
			(input: RequestInfo | URL, init?: RequestInit) => {
				expect(input instanceof Request ? input.url : input.toString()).toBe(
					hevyTokenUrl,
				);
				const body =
					init?.body instanceof URLSearchParams
						? init.body
						: new URLSearchParams();
				tokenCalls.push({
					grantType: body.get("grant_type"),
					code: body.get("code"),
					refreshToken: body.get("refresh_token"),
					clientId: body.get("client_id"),
					clientSecret: body.get("client_secret"),
				});
				const next = tokenResponses.shift();
				if (!next) {
					return Promise.reject(new Error("unexpected Hevy token request"));
				}
				return Promise.resolve(next());
			},
		);
		const handler = createWorkerFetchHandler({
			createValidationClient: () => createMockClient(),
			createRequestClient: (credential, _baseUrl, _onLog, kind) => {
				requestClients.push({ credential, kind });
				return createMockClient();
			},
			fetchHevyToken,
		});
		const env = {
			OAUTH_KV: createMemoryKV(),
			OAUTH_RESOURCE: undefined as string | undefined,
			HEVY_OAUTH_CLIENT_ID: "hevy-client-id",
			HEVY_OAUTH_CLIENT_SECRET: "hevy-client-secret",
			HEVY_OAUTH_BASE_URL: "https://hevy.example",
		};
		return { handler, env, tokenCalls };
	}

	function hevyTokenResponse(
		accessToken: string,
		refreshToken: string,
		userId?: string,
	): () => Response {
		const tokens = {
			access_token: accessToken,
			token_type: "Bearer",
			expires_in: 3600,
			refresh_token: refreshToken,
		};
		// Only the authorization-code response carries the user.
		const body = userId
			? { ...tokens, user_id: userId, username: "lifter", profile_pic: null }
			: tokens;
		return () =>
			new Response(JSON.stringify(body), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
	}

	function cookieHeader(response: Response): string {
		return response.headers
			.getSetCookie()
			.map((cookie) => cookie.split(";")[0])
			.join("; ");
	}

	async function signInWithHevy(
		harness: ReturnType<typeof createHevyOAuthHarness>,
	) {
		const { handler, env } = harness;
		const registration = await handler(
			registerRequest({
				redirect_uris: [redirectUri],
				token_endpoint_auth_method: "none",
				client_name: "Claude",
			}),
			env,
			testExecutionContext,
		);
		const client = (await registration.json()) as { client_id: string };
		const { verifier, challenge } = await createPkcePair();
		const authorizeUrl = new URL("https://worker.example/authorize");
		authorizeUrl.searchParams.set("response_type", "code");
		authorizeUrl.searchParams.set("client_id", client.client_id);
		authorizeUrl.searchParams.set("redirect_uri", redirectUri);
		authorizeUrl.searchParams.set("state", "client-state");
		authorizeUrl.searchParams.set("code_challenge", challenge);
		authorizeUrl.searchParams.set("code_challenge_method", "S256");

		// 1. The consent page offers Hevy sign-in, never an API-key field.
		const consent = await handler(
			new Request(authorizeUrl),
			env,
			testExecutionContext,
		);
		expect(consent.status).toBe(200);
		expect(consent.headers.get("x-frame-options")).toBe("DENY");
		const consentHtml = await consent.text();
		expect(consentHtml).toContain("Continue to Hevy");
		expect(consentHtml).not.toContain("hevy_api_key");
		const handle = /name="handle" value="([^"]+)"/.exec(consentHtml)?.[1];
		expect(handle).toBeTruthy();

		// 2. Approving sends the browser to Hevy with a bound state.
		const approval = await handler(
			new Request("https://worker.example/authorize", {
				method: "POST",
				headers: {
					origin: "https://worker.example",
					cookie: cookieHeader(consent),
				},
				body: new URLSearchParams({
					handle: handle as string,
					decision: "approve",
				}),
			}),
			env,
			testExecutionContext,
		);
		expect(approval.status).toBe(302);
		const hevyAuthorize = new URL(approval.headers.get("location") as string);
		expect(hevyAuthorize.origin + hevyAuthorize.pathname).toBe(
			"https://hevy.example/oauth/authorize",
		);
		expect(hevyAuthorize.searchParams.get("client_id")).toBe("hevy-client-id");
		expect(hevyAuthorize.searchParams.get("redirect_uri")).toBe(
			"https://worker.example/oauth/callback",
		);
		expect(hevyAuthorize.toString()).not.toContain("hevy-client-secret");
		const hevyState = hevyAuthorize.searchParams.get("state");
		expect(hevyState).toBeTruthy();

		// 3. Hevy redirects back; the Worker exchanges the code and finishes.
		const callbackUrl = new URL("https://worker.example/oauth/callback");
		callbackUrl.searchParams.set("code", "hevy-auth-code");
		callbackUrl.searchParams.set("state", hevyState as string);
		const callback = await handler(
			new Request(callbackUrl, {
				headers: { cookie: cookieHeader(approval) },
			}),
			env,
			testExecutionContext,
		);
		expect(callback.status).toBe(302);
		const clientRedirect = new URL(callback.headers.get("location") as string);
		expect(clientRedirect.origin + clientRedirect.pathname).toBe(redirectUri);
		expect(clientRedirect.searchParams.get("state")).toBe("client-state");
		const code = clientRedirect.searchParams.get("code") as string;
		expect(code).toBeTruthy();

		// 4. The MCP client redeems its code with PKCE.
		const tokenResult = await handler(
			tokenPostRequest({
				grant_type: "authorization_code",
				code,
				redirect_uri: redirectUri,
				client_id: client.client_id,
				code_verifier: verifier,
			}),
			env,
			testExecutionContext,
		);
		expect(tokenResult.status).toBe(200);
		const tokens = (await tokenResult.json()) as {
			access_token: string;
			refresh_token: string;
			expires_in: number;
		};
		return { client, tokens, approval, hevyState: hevyState as string };
	}

	it("signs in with Hevy, serves MCP with the Hevy token, and rotates it on refresh", async () => {
		const requestClients: Array<{
			credential: string;
			kind: string | undefined;
		}> = [];
		const harness = createHevyOAuthHarness(
			[
				hevyTokenResponse("hevy-access-1", "hevy-refresh-1", "hevy-user-1"),
				hevyTokenResponse("hevy-access-2", "hevy-refresh-2"),
			],
			requestClients,
		);
		const { handler, env, tokenCalls } = harness;
		const { client, tokens } = await signInWithHevy(harness);

		expect(tokenCalls).toEqual([
			{
				grantType: "authorization_code",
				code: "hevy-auth-code",
				refreshToken: null,
				clientId: "hevy-client-id",
				clientSecret: "hevy-client-secret",
			},
		]);
		// The MCP token expires before the one-hour Hevy token it carries.
		expect(tokens.expires_in).toBeLessThan(3600);
		expect(tokens.expires_in).toBeGreaterThan(3000);
		expect(tokens.access_token).not.toContain("hevy-access-1");
		const kvDump = JSON.stringify([...env.OAUTH_KV.store.entries()]);
		expect(kvDump).not.toContain("hevy-access-1");
		expect(kvDump).not.toContain("hevy-refresh-1");

		const mcpResult = await handler(
			jsonPostRequest(
				initializeBody,
				{ ...mcpHeaders, authorization: `Bearer ${tokens.access_token}` },
				OAUTH_RESOURCE,
			),
			env,
			testExecutionContext,
		);
		expect(mcpResult.status).toBe(200);
		expect(requestClients).toEqual([
			{ credential: "hevy-access-1", kind: "oauth" },
		]);

		const refreshResult = await handler(
			tokenPostRequest({
				grant_type: "refresh_token",
				refresh_token: tokens.refresh_token,
				client_id: client.client_id,
			}),
			env,
			testExecutionContext,
		);
		expect(refreshResult.status).toBe(200);
		expect(tokenCalls[1]).toMatchObject({
			grantType: "refresh_token",
			refreshToken: "hevy-refresh-1",
		});
		const refreshed = (await refreshResult.json()) as { access_token: string };
		const refreshedMcp = await handler(
			jsonPostRequest(
				initializeBody,
				{ ...mcpHeaders, authorization: `Bearer ${refreshed.access_token}` },
				OAUTH_RESOURCE,
			),
			env,
			testExecutionContext,
		);
		expect(refreshedMcp.status).toBe(200);
		expect(requestClients.at(-1)).toEqual({
			credential: "hevy-access-2",
			kind: "oauth",
		});
	});

	it("revokes the grant when Hevy rejects the refresh token", async () => {
		const harness = createHevyOAuthHarness(
			[
				hevyTokenResponse("hevy-access-1", "hevy-refresh-1", "hevy-user-1"),
				() =>
					new Response(JSON.stringify({ error: "invalid_grant" }), {
						status: 400,
						headers: { "content-type": "application/json" },
					}),
			],
			[],
		);
		const { handler, env } = harness;
		const { client, tokens } = await signInWithHevy(harness);
		const refreshResult = await handler(
			tokenPostRequest({
				grant_type: "refresh_token",
				refresh_token: tokens.refresh_token,
				client_id: client.client_id,
			}),
			env,
			testExecutionContext,
		);
		expect(refreshResult.status).toBe(400);
		expect(await refreshResult.json()).toMatchObject({
			error: "invalid_grant",
		});
		const afterRevocation = await handler(
			jsonPostRequest(
				initializeBody,
				{ ...mcpHeaders, authorization: `Bearer ${tokens.access_token}` },
				OAUTH_RESOURCE,
			),
			env,
			testExecutionContext,
		);
		expect(afterRevocation.status).toBe(401);
	});

	it("keeps the grant when Hevy is temporarily unavailable on refresh", async () => {
		const harness = createHevyOAuthHarness(
			[
				hevyTokenResponse("hevy-access-1", "hevy-refresh-1", "hevy-user-1"),
				() => new Response("busy", { status: 503 }),
				hevyTokenResponse("hevy-access-2", "hevy-refresh-2"),
			],
			[],
		);
		const { handler, env } = harness;
		const { client, tokens } = await signInWithHevy(harness);
		const refresh = () =>
			handler(
				tokenPostRequest({
					grant_type: "refresh_token",
					refresh_token: tokens.refresh_token,
					client_id: client.client_id,
				}),
				env,
				testExecutionContext,
			);
		const unavailable = await refresh();
		expect(unavailable.status).toBe(503);
		expect(await unavailable.json()).toMatchObject({
			error: "temporarily_unavailable",
		});
		expect((await refresh()).status).toBe(200);
	});

	it("returns access_denied to the client when the user declines at Hevy", async () => {
		const harness = createHevyOAuthHarness([], []);
		const { handler, env } = harness;
		const registration = await handler(
			registerRequest({
				redirect_uris: [redirectUri],
				token_endpoint_auth_method: "none",
			}),
			env,
			testExecutionContext,
		);
		const client = (await registration.json()) as { client_id: string };
		const { challenge } = await createPkcePair();
		const authorizeUrl = new URL("https://worker.example/authorize");
		authorizeUrl.searchParams.set("response_type", "code");
		authorizeUrl.searchParams.set("client_id", client.client_id);
		authorizeUrl.searchParams.set("redirect_uri", redirectUri);
		authorizeUrl.searchParams.set("state", "client-state");
		authorizeUrl.searchParams.set("code_challenge", challenge);
		authorizeUrl.searchParams.set("code_challenge_method", "S256");
		const consent = await handler(
			new Request(authorizeUrl),
			env,
			testExecutionContext,
		);
		const handle = /name="handle" value="([^"]+)"/.exec(
			await consent.text(),
		)?.[1] as string;
		const approval = await handler(
			new Request("https://worker.example/authorize", {
				method: "POST",
				headers: { cookie: cookieHeader(consent) },
				body: new URLSearchParams({ handle, decision: "approve" }),
			}),
			env,
			testExecutionContext,
		);
		const state = new URL(
			approval.headers.get("location") as string,
		).searchParams.get("state") as string;
		const callbackUrl = new URL("https://worker.example/oauth/callback");
		callbackUrl.searchParams.set("error", "access_denied");
		callbackUrl.searchParams.set("state", state);
		const callback = await handler(
			new Request(callbackUrl, { headers: { cookie: cookieHeader(approval) } }),
			env,
			testExecutionContext,
		);
		expect(callback.status).toBe(302);
		const location = new URL(callback.headers.get("location") as string);
		expect(location.searchParams.get("error")).toBe("access_denied");
		expect(location.searchParams.get("state")).toBe("client-state");
	});

	it("refuses a Hevy callback from a browser without the binding cookie", async () => {
		const harness = createHevyOAuthHarness(
			[hevyTokenResponse("hevy-access-1", "hevy-refresh-1", "hevy-user-1")],
			[],
		);
		const { handler, env } = harness;
		const { hevyState } = await signInWithHevy(harness);
		const replayUrl = new URL("https://worker.example/oauth/callback");
		replayUrl.searchParams.set("code", "stolen-code");
		replayUrl.searchParams.set("state", hevyState);
		const replay = await handler(
			new Request(replayUrl),
			env,
			testExecutionContext,
		);
		expect(replay.status).toBe(400);
	});

	it("fails closed when only one Hevy OAuth credential is configured", async () => {
		const harness = createHevyOAuthHarness([], []);
		const { handler } = harness;
		const env = { ...harness.env, HEVY_OAUTH_CLIENT_SECRET: "" };
		const response = await handler(
			new Request("https://worker.example/authorize?response_type=code"),
			env,
			testExecutionContext,
		);
		expect(response.status).toBe(500);
		expect(await response.text()).not.toContain("hevy-client-id");
	});
});
