import {
	AuthorizationError,
	CimdFetchError,
	type AuthRequest,
	type OAuthHelpers,
} from "@cloudflare/workers-oauth-provider";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import { z } from "zod";
import { HevyHttpError } from "@hevy-mcp/hevy-client";
import type { HevyClient } from "@hevy-mcp/hevy-client";
import {
	decodeAuthRequest,
	encodeAuthRequest,
	handleAuthorizeGet,
	handleAuthorizePost,
	hasOAuthAccessTokenFormat,
	renderAuthorizePage,
	type HevyOAuthDependencies,
} from "./worker-oauth.js";
import { createWorkerFetchHandler } from "./worker.js";
import { resetMemoryValidationCacheForTests } from "./validation-cache.js";
import {
	initializeMessage,
	jsonPostRequest,
	parseMcpResponse,
} from "./test-fixtures/mcp.js";

const OAUTH_RESOURCE = "https://mcp.hevy-mcp.dev/mcp";

class TestExecutionSpan implements Span {
	get isTraced(): boolean {
		return false;
	}

	/** Workers `Span` requires a span context; the test span stays inert. */
	spanContext(): TracingSpanContext {
		return { traceId: "", spanId: "", traceFlags: 0 };
	}

	setAttribute(_key: string, _value: boolean | number | string): this {
		return this;
	}

	setAttributes(
		_attributes: Record<string, boolean | number | string | undefined>,
	): this {
		return this;
	}

	recordException(_exception: Parameters<Span["recordException"]>[0]): void {}

	updateName(_name: string): this {
		return this;
	}

	setStatus(_status: TracingSpanStatus): this {
		return this;
	}

	addLink(_link: TracingSpanLink): this {
		return this;
	}

	addLinks(_links: readonly TracingSpanLink[]): this {
		return this;
	}

	end(): void {}
}

function createTestExecutionContext() {
	return {
		waitUntil(_promise: Promise<unknown>): void {},
		passThroughOnException(): void {},
		abort(_reason?: string): void {},
		mapVirtualHost(_fetcher: Fetcher, _port: number): string {
			throw new Error("mapVirtualHost is not used by these tests");
		},
		exports: {},
		props: {},
		tracing: {
			enterSpan<T, A extends unknown[]>(
				_name: string,
				callback: (span: Span, ...args: A) => T,
				...args: A
			): T {
				return callback(new TestExecutionSpan(), ...args);
			},
			startActiveSpan<T, A extends unknown[]>(
				_name: string,
				callback: (span: Span, ...args: A) => T,
				...args: A
			): T {
				return callback(new TestExecutionSpan(), ...args);
			},
			startSpan(_name: string): Span {
				return new TestExecutionSpan();
			},
			getActiveSpan(): Span | undefined {
				return undefined;
			},
			withActiveSpan<T, A extends unknown[]>(
				_span: Span,
				callback: (...args: A) => T,
				...args: A
			): T {
				return callback(...args);
			},
			Span: TestExecutionSpan,
		},
	} satisfies ExecutionContext;
}

let testExecutionContext = createTestExecutionContext();

const originalRetryDelays = process.env.HEVY_VALIDATION_RETRY_DELAYS_MS;

beforeAll(() => {
	process.env.HEVY_VALIDATION_RETRY_DELAYS_MS = "1,2";
});

afterAll(() => {
	if (originalRetryDelays === undefined) {
		delete process.env.HEVY_VALIDATION_RETRY_DELAYS_MS;
	} else {
		process.env.HEVY_VALIDATION_RETRY_DELAYS_MS = originalRetryDelays;
	}
});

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

const stringSchema = z.string();
type MemoryGetOptions = { readonly type?: string };
type TestOAuthEnv = typeof testExecutionContext;

function isString(
	value: string | MemoryGetOptions | undefined,
): value is string {
	return stringSchema.safeParse(value).success;
}

function createMockClient(overrides: Partial<HevyClient> = {}): HevyClient {
	return {
		getUserInfo: vi.fn().mockResolvedValue({ data: { id: "user" } }),
		...overrides,
	} as HevyClient;
}

const sampleAuthRequest: AuthRequest = {
	responseType: "code",
	clientId: "client-123",
	redirectUri: "https://claude.ai/api/mcp/auth_callback",
	scope: [],
	state: "state-xyz",
	resource: OAUTH_RESOURCE,
	codeChallenge: "challenge",
	codeChallengeMethod: "S256",
};

type FakeHelpers = Pick<
	OAuthHelpers,
	"parseAuthRequest" | "lookupClient" | "completeAuthorization"
>;

function createFakeHelpers(overrides: Partial<FakeHelpers> = {}): OAuthHelpers {
	const helpers: FakeHelpers = {
		parseAuthRequest: vi.fn().mockResolvedValue(sampleAuthRequest),
		lookupClient: vi.fn().mockResolvedValue({
			clientId: "client-123",
			clientName: "Claude",
			redirectUris: [sampleAuthRequest.redirectUri],
			tokenEndpointAuthMethod: "none",
		}),
		completeAuthorization: vi.fn().mockResolvedValue({
			redirectTo: `${sampleAuthRequest.redirectUri}?code=abc&state=state-xyz`,
		}),
		...overrides,
	};
	return helpers as OAuthHelpers;
}

function createDependencies(
	overrides: Partial<HevyOAuthDependencies<TestOAuthEnv>> = {},
): HevyOAuthDependencies<TestOAuthEnv> {
	return {
		validateApiKey: vi.fn().mockResolvedValue("valid"),
		serveMcp: vi.fn().mockResolvedValue(new Response("ok")),
		...overrides,
	};
}

function tokenPostRequest(fields: Record<string, string>): Request {
	return new Request("https://worker.example/token", {
		method: "POST",
		body: new URLSearchParams(fields),
	});
}

function registerRequest(
	body: Parameters<typeof jsonPostRequest>[0],
	headers: RequestInit["headers"] = { "content-type": "application/json" },
): Request {
	return jsonPostRequest(body, headers, "https://worker.example/register");
}

function authorizePostRequest(
	fields: Record<string, string>,
	signal?: AbortSignal,
): Request {
	return new Request("https://worker.example/authorize", {
		method: "POST",
		body: new URLSearchParams(fields),
		signal,
	});
}

function authorizeWithApiKey(apiKey: string, signal?: AbortSignal): Request {
	return authorizePostRequest(
		{
			oauth_request: encodeAuthRequest(sampleAuthRequest),
			hevy_api_key: apiKey,
		},
		signal,
	);
}

describe("OAuth helpers", () => {
	it.each([
		["3f2c8a9e-1b7d-4c6a-9e2f-abc123def456", false],
		["plain-api-key", false],
		["user:grant:secret", true],
		["a:b", false],
		["a:b:c:d", false],
		["::secret", false],
	])("classifies bearer value %j as OAuth token: %j", (token, expected) => {
		expect(hasOAuthAccessTokenFormat(token)).toBe(expected);
	});

	it("round-trips an auth request through encode/decode", () => {
		const encoded = encodeAuthRequest(sampleAuthRequest);
		expect(decodeAuthRequest(encoded)).toEqual(sampleAuthRequest);
	});

	it.each([
		["not base64 json", "%%%"],
		["non-object payload", btoa(JSON.stringify("nope"))],
		["missing clientId", btoa(JSON.stringify({ responseType: "code" }))],
		[
			"non-string scope entries",
			btoa(
				JSON.stringify({
					...sampleAuthRequest,
					scope: [42],
				}),
			),
		],
		[
			"array resource",
			btoa(
				JSON.stringify({
					...sampleAuthRequest,
					resource: [OAUTH_RESOURCE],
				}),
			),
		],
		[
			"missing PKCE code challenge",
			btoa(
				JSON.stringify({
					...sampleAuthRequest,
					codeChallenge: undefined,
				}),
			),
		],
		[
			"plain PKCE method",
			btoa(
				JSON.stringify({
					...sampleAuthRequest,
					codeChallengeMethod: "plain",
				}),
			),
		],
		[
			"implicit flow response type",
			btoa(
				JSON.stringify({
					...sampleAuthRequest,
					responseType: "token",
				}),
			),
		],
	])("rejects tampered auth request payloads: %s", (_label, encoded) => {
		expect(decodeAuthRequest(encoded)).toBeNull();
	});

	it("escapes HTML in the authorization page", () => {
		const page = renderAuthorizePage({
			clientName: '<script>alert("x")</script>',
			redirectUri: 'https://evil.example"><script>x</script>/cb',
			encodedRequest: 'abc" onmouseover="evil',
		});
		expect(page).not.toContain("<script>alert");
		expect(page).toContain("&lt;script&gt;");
		expect(page).toContain("abc&quot; onmouseover=&quot;evil");
	});
});

describe("authorize endpoint", () => {
	it("renders the consent form with the client name", async () => {
		const result = await handleAuthorizeGet(
			new Request(
				"https://worker.example/authorize?response_type=code&client_id=client-123",
			),
			createFakeHelpers(),
		);
		expect(result.status).toBe(200);
		expect(result.headers.get("content-type")).toContain("text/html");
		expect(result.headers.get("cache-control")).toBe("no-store");
		expect(result.headers.get("x-frame-options")).toBe("DENY");
		const body = await result.text();
		expect(body).toContain("Claude");
		expect(body).toContain('name="oauth_request"');
		expect(body).toContain('name="hevy_api_key"');
	});

	it("rejects authorization requests without a PKCE challenge", async () => {
		const result = await handleAuthorizeGet(
			new Request(
				"https://worker.example/authorize?response_type=code&client_id=client-123",
			),
			createFakeHelpers({
				parseAuthRequest: vi.fn().mockResolvedValue({
					...sampleAuthRequest,
					codeChallenge: undefined,
				}),
			}),
		);
		expect(result.status).toBe(400);
		expect(await result.text()).toContain("PKCE");
	});

	it("returns a safe 502 when completing authorization fails", async () => {
		const stderrSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const result = await handleAuthorizePost(
			authorizeWithApiKey("some-key"),
			testExecutionContext,
			createFakeHelpers({
				completeAuthorization: vi
					.fn()
					.mockRejectedValue(new Error("kv exploded")),
			}),
			createDependencies(),
		);
		expect(result.status).toBe(502);
		expect(await result.text()).toContain("could not be completed");
		const diagnostic = stderrSpy.mock.calls[0]?.[0];
		expect(diagnostic).toMatchObject({
			event: "worker.error",
			context: "oauth-complete-authorization",
		});
		expect(JSON.stringify(diagnostic)).not.toContain("kv exploded");
		stderrSpy.mockRestore();
	});

	it("rejects unknown clients with an actionable re-registration message", async () => {
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
		const result = await handleAuthorizeGet(
			new Request("https://worker.example/authorize?client_id=nope"),
			createFakeHelpers({
				lookupClient: vi.fn().mockResolvedValue(null),
			}),
		);
		expect(result.status).toBe(400);
		expect(await result.text()).toContain("Remove and re-add");
		expect(warnSpy).toHaveBeenCalledWith(
			expect.objectContaining({
				event: "worker.oauth_authorize_rejected",
				context: "oauth-authorize-client-lookup",
				reason: "invalid_client_id",
			}),
		);
		warnSpy.mockRestore();
	});

	it.each([
		{
			label: "expired or unknown client_id",
			error: new AuthorizationError("invalid_request", {
				description: "Invalid client_id",
			}),
			expectedReason: "invalid_client_id",
			expectedCode: "invalid_request",
			expectedBody: "Unknown or expired OAuth client registration",
		},
		{
			label: "invalid redirect URI",
			error: new AuthorizationError("invalid_request", {
				description: "Invalid redirect URI",
			}),
			expectedReason: "invalid_redirect_uri",
			expectedCode: "invalid_request",
			expectedBody: "Invalid authorization request.",
		},
		{
			label: "unconfigured resource",
			error: new AuthorizationError("invalid_target", {
				description:
					"The resource parameter must name exactly one configured protected resource",
			}),
			expectedReason: "invalid_resource",
			expectedCode: "invalid_target",
			expectedBody: "Invalid authorization request.",
		},
		{
			label: "unsupported response_type with untrusted token",
			error: new AuthorizationError("unsupported_response_type", {
				description:
					"The authorization server does not support response_type untrusted-secret-token",
			}),
			expectedReason: "unsupported_response_type",
			expectedCode: "unsupported_response_type",
			expectedBody: "Invalid authorization request.",
		},
		{
			label: "CIMD resolution failure",
			error: new CimdFetchError(
				"https://client.example/secret-path.json",
				new Error("HTTP 404"),
			),
			expectedReason: "cimd_fetch_failed",
			expectedCode: undefined,
			expectedBody: "Invalid authorization request.",
		},
	])(
		"logs a safe bounded reason when parseAuthRequest rejects: $label",
		async ({ error, expectedReason, expectedCode, expectedBody }) => {
			const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
			const result = await handleAuthorizeGet(
				new Request(
					"https://worker.example/authorize?client_id=secret-cid&state=secret-state",
				),
				createFakeHelpers({
					parseAuthRequest: vi.fn().mockRejectedValue(error),
				}),
			);
			expect(result.status).toBe(400);
			expect(await result.text()).toContain(expectedBody);
			const logged = warnSpy.mock.calls[0]?.[0];
			expect(logged).toMatchObject({
				event: "worker.oauth_authorize_rejected",
				context: "oauth-authorize-parse",
				reason: expectedReason,
			});
			if (expectedCode) {
				expect(logged).toMatchObject({ errorCode: expectedCode });
			}
			const serialized = JSON.stringify(logged);
			expect(serialized).not.toContain("secret-cid");
			expect(serialized).not.toContain("secret-state");
			expect(serialized).not.toContain("untrusted-secret-token");
			expect(serialized).not.toContain("secret-path.json");
			warnSpy.mockRestore();
		},
	);

	it("completes authorization with encrypted-at-rest props", async () => {
		const completeAuthorization = vi.fn().mockResolvedValue({
			redirectTo: `${sampleAuthRequest.redirectUri}?code=abc&state=state-xyz`,
		});
		const validateApiKey = vi.fn().mockResolvedValue("valid");
		const result = await handleAuthorizePost(
			authorizeWithApiKey(" secret-key "),
			testExecutionContext,
			createFakeHelpers({ completeAuthorization }),
			createDependencies({ validateApiKey }),
		);

		expect(result.status).toBe(302);
		expect(result.headers.get("location")).toContain("code=abc");
		expect(validateApiKey).toHaveBeenCalledWith(
			"secret-key",
			testExecutionContext,
			expect.any(AbortSignal),
			expect.any(Number),
		);
		expect(completeAuthorization).toHaveBeenCalledTimes(1);
		const options = completeAuthorization.mock.calls[0]?.[0];
		expect(options?.request).toEqual(sampleAuthRequest);
		expect(options?.props).toEqual({ hevyApiKey: "secret-key" });
		// SHA-256 of the API key, never the key itself.
		expect(options?.userId).toMatch(/^[0-9a-f]{64}$/);
		expect(options?.userId).not.toContain("secret-key");
	});

	it("re-renders the form when Hevy rejects the API key", async () => {
		const completeAuthorization = vi.fn();
		const result = await handleAuthorizePost(
			authorizeWithApiKey("bad-key"),
			testExecutionContext,
			createFakeHelpers({ completeAuthorization }),
			createDependencies({
				validateApiKey: vi.fn().mockResolvedValue("invalid"),
			}),
		);
		expect(result.status).toBe(401);
		expect(await result.text()).toContain("rejected this API key");
		expect(completeAuthorization).not.toHaveBeenCalled();
	});

	it("re-renders the form when Hevy validation is unavailable", async () => {
		const result = await handleAuthorizePost(
			authorizeWithApiKey("some-key"),
			testExecutionContext,
			createFakeHelpers(),
			createDependencies({
				validateApiKey: vi.fn().mockRejectedValue(new Error("upstream outage")),
			}),
		);

		expect(result.status).toBe(502);
		expect(result.headers.get("content-type")).toContain("text/html");
		expect(await result.text()).toContain(
			"Unable to validate the Hevy API key",
		);
	});

	it("re-renders the form when OAuth validation has a configuration error", async () => {
		const result = await handleAuthorizePost(
			authorizeWithApiKey("some-key"),
			testExecutionContext,
			createFakeHelpers(),
			createDependencies({
				validateApiKey: vi.fn().mockResolvedValue("config-error"),
			}),
		);

		expect(result.status).toBe(500);
		expect(result.headers.get("content-type")).toContain("text/html");
		expect(await result.text()).toContain("Worker configuration error");
	});

	it("rejects submissions without a usable auth request", async () => {
		const completeAuthorization = vi.fn();
		const result = await handleAuthorizePost(
			authorizePostRequest({
				oauth_request: "tampered",
				hevy_api_key: "some-key",
			}),
			testExecutionContext,
			createFakeHelpers({ completeAuthorization }),
			createDependencies(),
		);
		expect(result.status).toBe(400);
		expect(completeAuthorization).not.toHaveBeenCalled();
	});

	it("requires an API key before contacting Hevy", async () => {
		const validateApiKey = vi.fn().mockResolvedValue("valid");
		const result = await handleAuthorizePost(
			authorizeWithApiKey("   "),
			testExecutionContext,
			createFakeHelpers(),
			createDependencies({ validateApiKey }),
		);
		expect(result.status).toBe(400);
		expect(validateApiKey).not.toHaveBeenCalled();
	});

	it("projects an aborted OAuth validation as cancellation", async () => {
		const controller = new AbortController();
		const validateApiKey = vi.fn(
			(_apiKey: string, _env: TestOAuthEnv, signal?: AbortSignal) =>
				new Promise<"valid">((_resolve, reject) => {
					signal?.addEventListener(
						"abort",
						() => reject(new DOMException("request cancelled", "AbortError")),
						{ once: true },
					);
				}),
		);
		const pending = handleAuthorizePost(
			authorizeWithApiKey("some-key", controller.signal),
			testExecutionContext,
			createFakeHelpers(),
			createDependencies({ validateApiKey }),
		);
		await vi.waitFor(() => expect(validateApiKey).toHaveBeenCalledOnce());
		controller.abort(new DOMException("request cancelled", "AbortError"));
		const result = await pending;
		expect(result.status).toBe(499);
		expect(result.headers.get("content-type")).toContain("text/html");
		expect(await result.text()).toContain("Request cancelled");
	});

	it("preserves an OAuth validation deadline outcome", async () => {
		const pending = handleAuthorizePost(
			authorizeWithApiKey("some-key"),
			testExecutionContext,
			createFakeHelpers(),
			createDependencies({
				validateApiKey: vi.fn().mockRejectedValue(
					new HevyHttpError("deadline", {
						method: "GET",
						endpoint: "/v1/user/info",
						code: "HEVY_DEADLINE_EXCEEDED",
						phase: "dispatch",
						operationSafety: "read",
						commitState: "not_sent",
						safeToRetry: false,
						outcome: "deadline_exceeded",
					}),
				),
			}),
		);
		const result = await pending;
		expect(result.status).toBe(504);
		expect(result.headers.get("content-type")).toContain("text/html");
		expect(await result.text()).toContain("Request deadline exceeded");
	});
});

interface MemoryKVEntry {
	value: string;
}

function createMemoryKV() {
	const store = new Map<string, MemoryKVEntry>();
	return {
		store,
		get(key: string, options?: MemoryGetOptions | string) {
			const entry = store.get(key);
			if (!entry) return Promise.resolve(null);
			const type = isString(options) ? options : options?.type;
			if (type === "json") {
				try {
					return Promise.resolve(JSON.parse(entry.value));
				} catch (error) {
					return Promise.reject(error);
				}
			}
			return Promise.resolve(entry.value);
		},
		put(key: string, value: string) {
			store.set(key, { value });
			return Promise.resolve();
		},
		delete(key: string) {
			store.delete(key);
			return Promise.resolve();
		},
		list(options?: { prefix?: string }) {
			const prefix = options?.prefix ?? "";
			return Promise.resolve({
				keys: [...store.keys()]
					.filter((name) => name.startsWith(prefix))
					.map((name) => ({ name })),
				list_complete: true,
			});
		},
	};
}

function base64UrlEncode(bytes: Uint8Array): string {
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary)
		.replaceAll("+", "-")
		.replaceAll("/", "_")
		.replace(/=+$/, "");
}

async function createPkcePair() {
	const verifier = base64UrlEncode(crypto.getRandomValues(new Uint8Array(32)));
	const challenge = base64UrlEncode(
		new Uint8Array(
			await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
		),
	);
	return { verifier, challenge };
}

const initializeBody = initializeMessage(1, "oauth-test");
const mcpHeaders = {
	accept: "application/json, text/event-stream",
	"content-type": "application/json",
};

describe("OAuth-enabled Worker fetch handler", () => {
	const redirectUri = "https://claude.ai/api/mcp/auth_callback";

	function createHandlerWithEnv(
		dependencies: Parameters<typeof createWorkerFetchHandler>[0] = {},
	) {
		const handler = createWorkerFetchHandler({
			createValidationClient: () => createMockClient(),
			createRequestClient: () => createMockClient(),
			...dependencies,
		});
		const env = {
			OAUTH_KV: createMemoryKV(),
			OAUTH_RESOURCE: undefined as string | undefined,
		};
		return { handler, env };
	}

	async function issueAccessTokenForValidationTest(
		handler: ReturnType<typeof createHandlerWithEnv>["handler"],
		env: ReturnType<typeof createHandlerWithEnv>["env"],
		apiKey: string,
	) {
		const registration = await handler(
			registerRequest({
				redirect_uris: [redirectUri],
				token_endpoint_auth_method: "none",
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
		authorizeUrl.searchParams.set("state", "s");
		authorizeUrl.searchParams.set("code_challenge", challenge);
		authorizeUrl.searchParams.set("code_challenge_method", "S256");
		const consentHtml = await (
			await handler(new Request(authorizeUrl), env, testExecutionContext)
		).text();
		const encodedRequest = /name="oauth_request" value="([^"]+)"/.exec(
			consentHtml,
		)?.[1] as string;
		const approval = await handler(
			new Request("https://worker.example/authorize", {
				method: "POST",
				body: new URLSearchParams({
					oauth_request: encodedRequest,
					hevy_api_key: apiKey,
				}),
			}),
			env,
			testExecutionContext,
		);
		const code = new URL(
			approval.headers.get("location") as string,
		).searchParams.get("code") as string;
		const tokens = (await (
			await handler(
				tokenPostRequest({
					grant_type: "authorization_code",
					code,
					redirect_uri: redirectUri,
					client_id: client.client_id,
					code_verifier: verifier,
				}),
				env,
				testExecutionContext,
			)
		).json()) as { access_token: string };
		return tokens;
	}

	it("serves OAuth discovery metadata when OAUTH_KV is bound", async () => {
		const { handler, env } = createHandlerWithEnv();
		const authServer = await handler(
			new Request(
				"https://worker.example/.well-known/oauth-authorization-server",
			),
			env,
			testExecutionContext,
		);
		expect(authServer.status).toBe(200);
		expect(await authServer.json()).toMatchObject({
			authorization_endpoint: "https://worker.example/authorize",
			token_endpoint: "https://worker.example/token",
			registration_endpoint: "https://worker.example/register",
			scopes_supported: ["mcp"],
			client_id_metadata_document_supported: true,
			code_challenge_methods_supported: ["S256"],
		});

		const resource = await handler(
			new Request(
				"https://mcp.hevy-mcp.dev/.well-known/oauth-protected-resource/mcp",
			),
			env,
			testExecutionContext,
		);
		expect(resource.status).toBe(200);
		expect(await resource.json()).toMatchObject({
			resource: OAUTH_RESOURCE,
		});
	});

	it("uses the configured OAuth resource for metadata and challenges", async () => {
		const resource = "https://mcp.fork.example/mcp";
		const { handler, env } = createHandlerWithEnv();
		env.OAUTH_RESOURCE = resource;

		const metadata = await handler(
			new Request(
				"https://mcp.fork.example/.well-known/oauth-protected-resource/mcp",
			),
			env,
			testExecutionContext,
		);
		expect(metadata.status).toBe(200);
		expect(await metadata.json()).toMatchObject({ resource });

		const challenge = await handler(
			new Request(resource, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: "{}",
			}),
			env,
			testExecutionContext,
		);
		expect(challenge.status).toBe(401);
		expect(challenge.headers.get("www-authenticate")).toContain(
			'resource_metadata="https://mcp.fork.example/.well-known/oauth-protected-resource/mcp"',
		);
	});

	it("keeps discovery paths returning 404 without OAUTH_KV", async () => {
		const { handler } = createHandlerWithEnv();
		const result = await handler(
			new Request(
				"https://worker.example/.well-known/oauth-authorization-server",
			),
			{},
			testExecutionContext,
		);
		expect(result.status).toBe(404);
	});

	it("falls back to legacy behavior when OAUTH_KV is not a KV namespace", async () => {
		const stderrSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const { handler } = createHandlerWithEnv();
		const env = { OAUTH_KV: "not-a-kv-namespace" };

		const discovery = await handler(
			new Request(
				"https://worker.example/.well-known/oauth-authorization-server",
			),
			env,
			testExecutionContext,
		);
		expect(discovery.status).toBe(404);

		const legacy = await handler(
			jsonPostRequest(initializeBody, {
				...mcpHeaders,
				authorization: "Bearer raw-hevy-api-key",
			}),
			env,
			testExecutionContext,
		);
		expect(legacy.status).toBe(200);
		expect(JSON.stringify(stderrSpy.mock.calls)).toContain(
			"oauth-kv-misconfigured",
		);
		stderrSpy.mockRestore();
	});

	it("challenges unauthenticated /mcp requests with resource metadata", async () => {
		const { handler, env } = createHandlerWithEnv();
		const result = await handler(
			new Request(OAUTH_RESOURCE, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: "{}",
			}),
			env,
			testExecutionContext,
		);
		expect(result.status).toBe(401);
		expect(result.headers.get("www-authenticate")).toContain(
			'resource_metadata="https://mcp.hevy-mcp.dev/.well-known/oauth-protected-resource/mcp"',
		);
	});

	it("keeps serving raw Hevy API keys on the legacy path", async () => {
		const createValidationClient = vi.fn(() => createMockClient());
		const { handler, env } = createHandlerWithEnv({
			createValidationClient,
		});
		const result = await handler(
			jsonPostRequest(initializeBody, {
				...mcpHeaders,
				authorization: "Bearer raw-hevy-api-key",
			}),
			env,
			testExecutionContext,
		);
		expect(result.status).toBe(200);
		expect(createValidationClient).toHaveBeenCalledTimes(1);
		expect(await parseMcpResponse(result)).toMatchObject({ id: 1 });
	});

	it("keeps preflight handling and routes OAuth GET requests", async () => {
		const { handler, env } = createHandlerWithEnv();
		const preflight = await handler(
			new Request("https://worker.example/mcp", { method: "OPTIONS" }),
			env,
			testExecutionContext,
		);
		expect(preflight.status).toBe(204);
		expect(preflight.headers.get("access-control-allow-methods")).toBe(
			"POST, OPTIONS",
		);

		const get = await handler(
			new Request(OAUTH_RESOURCE, { method: "GET" }),
			env,
			testExecutionContext,
		);
		expect(get.status).toBe(401);
		expect(get.headers.get("www-authenticate")).toContain(
			'resource_metadata="https://mcp.hevy-mcp.dev/.well-known/oauth-protected-resource/mcp"',
		);
	});

	it("allows browser origins to reach the OAuth provider", async () => {
		const { handler, env } = createHandlerWithEnv();
		const result = await handler(
			new Request(OAUTH_RESOURCE, {
				method: "POST",
				headers: {
					origin: "https://claude.ai",
					authorization: "Bearer user:grant:secret",
				},
				body: "{}",
			}),
			env,
			testExecutionContext,
		);
		expect(result.status).toBe(401);
		expect(result.headers.get("access-control-allow-origin")).toBe(
			"https://claude.ai",
		);
	});

	it("registers a ChatGPT browser client from its web origin", async () => {
		const { handler, env } = createHandlerWithEnv();
		const result = await handler(
			registerRequest(
				{
					client_name: "ChatGPT",
					redirect_uris: [
						"https://chatgpt.com/connector_platform_oauth_redirect",
					],
					token_endpoint_auth_method: "none",
				},
				{
					"content-type": "application/json",
					origin: "https://chatgpt.com",
				},
			),
			env,
			testExecutionContext,
		);

		expect(result.status).toBe(201);
		expect(result.headers.get("access-control-allow-origin")).toBe(
			"https://chatgpt.com",
		);
		expect(await result.json()).toMatchObject({
			client_name: "ChatGPT",
			redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"],
			token_endpoint_auth_method: "none",
		});
	});

	it("registers a ChatGPT legacy browser client from its web origin", async () => {
		const { handler, env } = createHandlerWithEnv();
		const result = await handler(
			registerRequest(
				{
					client_name: "ChatGPT",
					redirect_uris: [
						"https://chatgpt.com/connector_platform_oauth_redirect",
					],
					token_endpoint_auth_method: "none",
				},
				{
					"content-type": "application/json",
					origin: "https://chat.openai.com",
				},
			),
			env,
			testExecutionContext,
		);

		expect(result.status).toBe(201);
		expect(result.headers.get("access-control-allow-origin")).toBe(
			"https://chat.openai.com",
		);
	});

	it("rejects unconfigured OAuth browser origins", async () => {
		const { handler, env } = createHandlerWithEnv();
		const result = await handler(
			registerRequest(
				{
					client_name: "Untrusted client",
					redirect_uris: ["https://browser.example/callback"],
				},
				{
					"content-type": "application/json",
					origin: "https://browser.example",
				},
			),
			env,
			testExecutionContext,
		);

		expect(result.status).toBe(403);
		expect(result.headers.get("access-control-allow-origin")).toBeNull();
		expect(result.headers.get("vary")).toBe("Origin");
	});

	it("completes the full OAuth flow and serves MCP requests", async () => {
		const { handler, env } = createHandlerWithEnv();

		// 1. Dynamic client registration (RFC 7591), as Claude.ai performs it.
		const registration = await handler(
			registerRequest({
				client_name: "Claude",
				redirect_uris: [redirectUri],
				token_endpoint_auth_method: "none",
			}),
			env,
			testExecutionContext,
		);
		expect(registration.status).toBe(201);
		const client = (await registration.json()) as { client_id: string };
		expect(client.client_id).toBeTruthy();

		// 2. Authorization request renders the consent form.
		const { verifier, challenge } = await createPkcePair();
		const authorizeUrl = new URL("https://worker.example/authorize");
		authorizeUrl.searchParams.set("response_type", "code");
		authorizeUrl.searchParams.set("client_id", client.client_id);
		authorizeUrl.searchParams.set("redirect_uri", redirectUri);
		authorizeUrl.searchParams.set("state", "state-123");
		authorizeUrl.searchParams.set("code_challenge", challenge);
		authorizeUrl.searchParams.set("code_challenge_method", "S256");
		const consent = await handler(
			new Request(authorizeUrl),
			env,
			testExecutionContext,
		);
		expect(consent.status).toBe(200);
		const consentHtml = await consent.text();
		const encodedRequest = /name="oauth_request" value="([^"]+)"/.exec(
			consentHtml,
		)?.[1];
		expect(encodedRequest).toBeTruthy();

		// 3. The user submits their Hevy API key.
		const approval = await handler(
			new Request("https://worker.example/authorize", {
				method: "POST",
				headers: { origin: "https://worker.example" },
				body: new URLSearchParams({
					oauth_request: encodedRequest as string,
					hevy_api_key: "users-hevy-api-key",
				}),
			}),
			env,
			testExecutionContext,
		);
		expect(approval.status).toBe(302);
		const redirect = new URL(approval.headers.get("location") as string);
		expect(redirect.origin + redirect.pathname).toBe(redirectUri);
		expect(redirect.searchParams.get("state")).toBe("state-123");
		const code = redirect.searchParams.get("code");
		expect(code).toBeTruthy();

		// 4. Authorization code + PKCE verifier exchange for tokens.
		const tokenResult = await handler(
			tokenPostRequest({
				grant_type: "authorization_code",
				code: code as string,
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
			refresh_token?: string;
			token_type: string;
		};
		expect(tokens.token_type.toLowerCase()).toBe("bearer");
		expect(hasOAuthAccessTokenFormat(tokens.access_token)).toBe(true);
		expect(tokens.access_token).not.toContain("users-hevy-api-key");
		expect(tokens.refresh_token).toBeTruthy();

		// The Hevy API key is never stored in plaintext in KV.
		const kvDump = JSON.stringify([...env.OAUTH_KV.store.entries()]);
		expect(kvDump).not.toContain("users-hevy-api-key");

		// 5. The access token authorizes MCP requests.
		const requestClients: string[] = [];
		const { handler: mcpHandler } = createHandlerWithEnv({
			createRequestClient: (apiKey: string) => {
				requestClients.push(apiKey);
				return createMockClient();
			},
		});
		const mcpResult = await mcpHandler(
			jsonPostRequest(
				initializeBody,
				{
					...mcpHeaders,
					authorization: `Bearer ${tokens.access_token}`,
				},
				OAUTH_RESOURCE,
			),
			env,
			testExecutionContext,
		);
		expect(mcpResult.status).toBe(200);
		expect(await parseMcpResponse(mcpResult)).toMatchObject({ id: 1 });
		// The decrypted grant props resupply the original Hevy API key.
		expect(requestClients).toEqual(["users-hevy-api-key"]);

		// 6. The refresh-token grant issues a new working access token.
		const refreshResult = await handler(
			tokenPostRequest({
				grant_type: "refresh_token",
				refresh_token: tokens.refresh_token as string,
				client_id: client.client_id,
			}),
			env,
			testExecutionContext,
		);
		expect(refreshResult.status).toBe(200);
		const refreshed = (await refreshResult.json()) as {
			access_token: string;
		};
		const refreshedMcpResult = await mcpHandler(
			jsonPostRequest(
				initializeBody,
				{
					...mcpHeaders,
					authorization: `Bearer ${refreshed.access_token}`,
				},
				OAUTH_RESOURCE,
			),
			env,
			testExecutionContext,
		);
		expect(refreshedMcpResult.status).toBe(200);
		expect(requestClients).toEqual([
			"users-hevy-api-key",
			"users-hevy-api-key",
		]);

		// 7. A bogus OAuth-shaped token is rejected with a challenge.
		const rejected = await mcpHandler(
			jsonPostRequest(
				initializeBody,
				{
					"content-type": "application/json",
					authorization: "Bearer forged:token:value",
				},
				OAUTH_RESOURCE,
			),
			env,
			testExecutionContext,
		);
		expect(rejected.status).toBe(401);
	});

	it("accepts Claude's published CIMD metadata with an optional JWT grant", async () => {
		const clientId = "https://claude.ai/oauth/mcp-oauth-client-metadata";
		const metadata = {
			client_id: clientId,
			client_name: "Claude",
			client_uri: "https://claude.ai",
			redirect_uris: [redirectUri],
			grant_types: [
				"authorization_code",
				"refresh_token",
				"urn:ietf:params:oauth:grant-type:jwt-bearer",
			],
			response_types: ["code"],
			token_endpoint_auth_method: "none",
		};
		const fetchMock = vi.fn((_input: RequestInfo | URL) =>
			Promise.resolve(Response.json(metadata)),
		);
		vi.stubGlobal("fetch", fetchMock);
		const { handler, env } = createHandlerWithEnv();
		const { challenge } = await createPkcePair();
		const authorizeUrl = new URL("https://worker.example/authorize");
		authorizeUrl.searchParams.set("response_type", "code");
		authorizeUrl.searchParams.set("client_id", clientId);
		authorizeUrl.searchParams.set("redirect_uri", redirectUri);
		authorizeUrl.searchParams.set("code_challenge", challenge);
		authorizeUrl.searchParams.set("code_challenge_method", "S256");
		authorizeUrl.searchParams.set("state", "claude-state");
		authorizeUrl.searchParams.set("scope", "mcp");
		authorizeUrl.searchParams.set("resource", OAUTH_RESOURCE);

		const result = await handler(
			new Request(authorizeUrl),
			env,
			testExecutionContext,
		);

		// Regression coverage for issue #942: provider 0.10.0 rejected
		// Claude's optional JWT grant; 0.10.2 negotiates it away and renders
		// the consent page.
		expect(result.status).toBe(200);
		expect(await result.text()).toContain("Claude");
		expect(fetchMock).toHaveBeenCalled();
		for (const [input] of fetchMock.mock.calls) {
			const requestedUrl =
				input instanceof Request
					? input.url
					: input instanceof URL
						? input.href
						: input;
			expect(requestedUrl).toBe(clientId);
		}
	});

	it("completes the CIMD OAuth flow and serves MCP requests", async () => {
		const clientId = "https://chatgpt.com/oauth/hevy-mcp/client.json";
		const cimdRedirectUri = "https://chatgpt.com/connector/oauth/test-callback";
		const metadata = {
			client_id: clientId,
			client_name: "ChatGPT",
			redirect_uris: [cimdRedirectUri],
			token_endpoint_auth_methods_supported: ["none", "private_key_jwt"],
		};
		const fetchMock = vi.fn(() => Promise.resolve(Response.json(metadata)));
		vi.stubGlobal("fetch", fetchMock);
		const { handler, env } = createHandlerWithEnv();

		const { verifier, challenge } = await createPkcePair();
		const resource = OAUTH_RESOURCE;
		const authorizeUrl = new URL("https://worker.example/authorize");
		authorizeUrl.searchParams.set("response_type", "code");
		authorizeUrl.searchParams.set("client_id", clientId);
		authorizeUrl.searchParams.set("redirect_uri", cimdRedirectUri);
		authorizeUrl.searchParams.set("state", "cimd-state");
		authorizeUrl.searchParams.set("code_challenge", challenge);
		authorizeUrl.searchParams.set("code_challenge_method", "S256");
		authorizeUrl.searchParams.set("resource", resource);

		const consent = await handler(
			new Request(authorizeUrl),
			env,
			testExecutionContext,
		);
		expect(consent.status).toBe(200);
		const consentHtml = await consent.text();
		expect(consentHtml).toContain("ChatGPT");
		const encodedRequest = /name="oauth_request" value="([^"]+)"/.exec(
			consentHtml,
		)?.[1];
		expect(encodedRequest).toBeTruthy();

		const approval = await handler(
			new Request("https://worker.example/authorize", {
				method: "POST",
				headers: { origin: "https://worker.example" },
				body: new URLSearchParams({
					oauth_request: encodedRequest as string,
					hevy_api_key: "cimd-users-hevy-api-key",
				}),
			}),
			env,
			testExecutionContext,
		);
		expect(approval.status).toBe(302);
		const redirect = new URL(approval.headers.get("location") as string);
		expect(redirect.origin + redirect.pathname).toBe(cimdRedirectUri);
		expect(redirect.searchParams.get("state")).toBe("cimd-state");
		const code = redirect.searchParams.get("code");
		expect(code).toBeTruthy();

		const tokenResult = await handler(
			tokenPostRequest({
				grant_type: "authorization_code",
				code: code as string,
				redirect_uri: cimdRedirectUri,
				client_id: clientId,
				code_verifier: verifier,
				resource,
			}),
			env,
			testExecutionContext,
		);
		expect(tokenResult.status).toBe(200);
		const tokens = (await tokenResult.json()) as {
			access_token: string;
			token_type: string;
		};
		expect(tokens.token_type.toLowerCase()).toBe("bearer");
		expect(hasOAuthAccessTokenFormat(tokens.access_token)).toBe(true);
		expect(
			[...env.OAUTH_KV.store.keys()].some((key) => key.startsWith("client:")),
		).toBe(false);

		const requestClients: string[] = [];
		const { handler: mcpHandler } = createHandlerWithEnv({
			createRequestClient: (apiKey: string) => {
				requestClients.push(apiKey);
				return createMockClient();
			},
		});
		const mcpResult = await mcpHandler(
			jsonPostRequest(
				initializeBody,
				{
					...mcpHeaders,
					authorization: `Bearer ${tokens.access_token}`,
				},
				OAUTH_RESOURCE,
			),
			env,
			testExecutionContext,
		);
		expect(mcpResult.status).toBe(200);
		expect(await parseMcpResponse(mcpResult)).toMatchObject({ id: 1 });
		expect(requestClients).toEqual(["cimd-users-hevy-api-key"]);
		expect(fetchMock).toHaveBeenCalled();
	});

	it.each([
		{
			name: "a mismatched client ID",
			metadata: {
				client_id: "https://chatgpt.com/oauth/hevy-mcp/other.json",
				client_name: "ChatGPT",
				redirect_uris: ["https://chatgpt.com/connector/oauth/test-callback"],
			},
		},
		{
			name: "a missing redirect URI",
			metadata: {
				client_id: "https://chatgpt.com/oauth/hevy-mcp/client.json",
				client_name: "ChatGPT",
				redirect_uris: ["https://chatgpt.com/connector/oauth/other-callback"],
			},
		},
	])("rejects CIMD authorization with $name", async ({ metadata }) => {
		const clientId = "https://chatgpt.com/oauth/hevy-mcp/client.json";
		const redirectUri = "https://chatgpt.com/connector/oauth/test-callback";
		vi.stubGlobal(
			"fetch",
			vi.fn(() => Promise.resolve(Response.json(metadata))),
		);
		const { handler, env } = createHandlerWithEnv();
		const authorizeUrl = new URL("https://worker.example/authorize");
		authorizeUrl.searchParams.set("response_type", "code");
		authorizeUrl.searchParams.set("client_id", clientId);
		authorizeUrl.searchParams.set("redirect_uri", redirectUri);
		authorizeUrl.searchParams.set("state", "invalid-cimd-state");
		authorizeUrl.searchParams.set("code_challenge", "challenge");
		authorizeUrl.searchParams.set("code_challenge_method", "S256");

		const result = await handler(
			new Request(authorizeUrl),
			env,
			testExecutionContext,
		);
		expect(result.status).toBe(400);
		expect(await result.text()).toContain("Invalid authorization request.");
		const keyNames = [...env.OAUTH_KV.store.keys()];
		expect(keyNames.some((key) => key.startsWith("client:"))).toBe(false);
		expect(keyNames.some((key) => key.startsWith("grant:"))).toBe(false);
		expect(keyNames.some((key) => key.startsWith("token:"))).toBe(false);
	});

	it("returns 401 when the stored Hevy API key was revoked upstream", async () => {
		const revokedValidation = vi.fn(() =>
			createMockClient({
				getUserInfo: vi.fn().mockRejectedValue(
					new HevyHttpError("HTTP 401", {
						status: 401,
						method: "GET",
						endpoint: "/v1/user/info",
					}),
				),
			}),
		);
		const validValidation = vi.fn(() => createMockClient());
		let validationFactory = validValidation;
		const { handler, env } = createHandlerWithEnv({
			createValidationClient: () => validationFactory(),
		});

		const tokens = await issueAccessTokenForValidationTest(
			handler,
			env,
			"soon-revoked-key",
		);

		// The key gets revoked in Hevy after the grant was issued. Clear the
		// validation cache entry the approval step above just wrote, so this
		// request re-checks Hevy instead of reusing that now-stale "valid" verdict.
		for (const key of [...env.OAUTH_KV.store.keys()]) {
			if (key.startsWith("keyvalid:")) env.OAUTH_KV.store.delete(key);
		}
		validationFactory = revokedValidation;
		const result = await handler(
			jsonPostRequest(
				initializeBody,
				{
					"content-type": "application/json",
					authorization: `Bearer ${tokens.access_token}`,
				},
				OAUTH_RESOURCE,
			),
			env,
			testExecutionContext,
		);
		expect(result.status).toBe(401);
		expect(result.headers.get("www-authenticate")).toContain(
			'error="invalid_token"',
		);
	});

	it("logs the upstream status when key validation throws for an authorized MCP request", async () => {
		const validValidation = vi.fn(() => createMockClient());
		const throwingValidation = vi.fn(() =>
			createMockClient({
				getUserInfo: vi.fn().mockRejectedValue(
					new HevyHttpError("HTTP 503", {
						status: 503,
						method: "GET",
						endpoint: "/v1/user/info",
						code: "HEVY_RETRY_EXHAUSTED",
					}),
				),
			}),
		);
		let validationFactory = validValidation;
		const { handler, env } = createHandlerWithEnv({
			createValidationClient: () => validationFactory(),
		});

		const tokens = await issueAccessTokenForValidationTest(
			handler,
			env,
			"flaky-connection-key",
		);

		// Force a live validation call: the approval step above already cached
		// this key as valid, which would otherwise mask the throw below.
		for (const key of [...env.OAUTH_KV.store.keys()]) {
			if (key.startsWith("keyvalid:")) env.OAUTH_KV.store.delete(key);
		}
		validationFactory = throwingValidation;
		const stderrSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const result = await handler(
			jsonPostRequest(
				initializeBody,
				{
					"content-type": "application/json",
					authorization: `Bearer ${tokens.access_token}`,
				},
				OAUTH_RESOURCE,
			),
			env,
			testExecutionContext,
		);

		expect(result.status).toBe(502);
		const diagnostic = JSON.stringify(stderrSpy.mock.calls);
		expect(diagnostic).toContain("oauth-mcp-validation");
		expect(diagnostic).toContain("HevyHttpError");
		expect(diagnostic).toContain("503");
		expect(diagnostic).toContain("HEVY_RETRY_EXHAUSTED");
		stderrSpy.mockRestore();
	});

	describe("OAuth /mcp method and path contract matches the legacy path", () => {
		it("rejects GET /mcp with 405 instead of opening an unbounded SSE stream", async () => {
			const { handler, env } = createHandlerWithEnv();
			const tokens = await issueAccessTokenForValidationTest(
				handler,
				env,
				"oauth-get-key",
			);
			const result = await handler(
				new Request(OAUTH_RESOURCE, {
					method: "GET",
					headers: {
						accept: "text/event-stream",
						authorization: `Bearer ${tokens.access_token}`,
					},
				}),
				env,
				testExecutionContext,
			);
			await result.body?.cancel();
			expect({
				status: result.status,
				contentType: result.headers.get("content-type"),
			}).toEqual({
				status: 405,
				contentType: expect.not.stringContaining("event-stream"),
			});
			expect(result.headers.get("allow")).toBe("POST, OPTIONS");
		});

		it("rejects DELETE /mcp with 405 like the legacy path", async () => {
			const { handler, env } = createHandlerWithEnv();
			const tokens = await issueAccessTokenForValidationTest(
				handler,
				env,
				"oauth-delete-key",
			);
			const result = await handler(
				new Request(OAUTH_RESOURCE, {
					method: "DELETE",
					headers: { authorization: `Bearer ${tokens.access_token}` },
				}),
				env,
				testExecutionContext,
			);
			expect(result.status).toBe(405);
		});

		it("does not validate the key against Hevy for a rejected method", async () => {
			const getUserInfo = vi.fn().mockResolvedValue({ data: { id: "user" } });
			const { handler, env } = createHandlerWithEnv({
				createValidationClient: () =>
					createMockClient({ getUserInfo } as Partial<HevyClient>),
			});
			const tokens = await issueAccessTokenForValidationTest(
				handler,
				env,
				"oauth-no-validate-key",
			);
			getUserInfo.mockClear();
			resetMemoryValidationCacheForTests();
			await handler(
				new Request(OAUTH_RESOURCE, {
					method: "GET",
					headers: { authorization: `Bearer ${tokens.access_token}` },
				}),
				env,
				testExecutionContext,
			);
			expect(getUserInfo).not.toHaveBeenCalled();
		});

		it("serves MCP only at exactly /mcp, not at /mcp/<anything>", async () => {
			const { handler, env } = createHandlerWithEnv();
			const tokens = await issueAccessTokenForValidationTest(
				handler,
				env,
				"oauth-subpath-key",
			);
			const result = await handler(
				jsonPostRequest(
					initializeMessage(1, "subpath"),
					{
						accept: "application/json, text/event-stream",
						"content-type": "application/json",
						authorization: `Bearer ${tokens.access_token}`,
					},
					`${OAUTH_RESOURCE}/anything`,
				),
				env,
				testExecutionContext,
			);
			await result.body?.cancel();
			expect(result.status).toBe(404);
		});
	});

	it("renders the redirect URI host and marks the client name as self-asserted", async () => {
		const { handler, env } = createHandlerWithEnv();
		const evilRedirect = "https://evil.example/callback";
		const registration = await handler(
			registerRequest({
				client_name: "Claude",
				redirect_uris: [evilRedirect],
				token_endpoint_auth_method: "none",
			}),
			env,
			testExecutionContext,
		);
		const client = (await registration.json()) as { client_id: string };
		const { challenge } = await createPkcePair();
		const url = new URL("https://worker.example/authorize");
		url.searchParams.set("response_type", "code");
		url.searchParams.set("client_id", client.client_id);
		url.searchParams.set("redirect_uri", evilRedirect);
		url.searchParams.set("state", "s");
		url.searchParams.set("code_challenge", challenge);
		url.searchParams.set("code_challenge_method", "S256");
		const page = await handler(new Request(url), env, testExecutionContext);
		const html = await page.text();
		expect(page.status).toBe(200);
		expect(html).toContain("calling itself <strong>Claude</strong>");
		expect(html).toContain("redirected to <strong>evil.example</strong>");
	});

	it("completes the Google Gemini confidential DCR flow with empty state and serves MCP requests", async () => {
		const requestClients: string[] = [];
		const { handler, env } = createHandlerWithEnv({
			createRequestClient: (apiKey: string) => {
				requestClients.push(apiKey);
				return createMockClient();
			},
		});
		const geminiRedirectUris = [
			"https://oauth-redirect-sandbox.googleusercontent.com/r/user_bound_custom-mcp-test123",
			"https://oauth-redirect-test.googleusercontent.com/r/user_bound_custom-mcp-test123",
			"https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-test123",
			"https://oauth-redirect-sandbox.googleusercontent.com/a/user_bound_custom-mcp-test123",
			"https://oauth-redirect-test.googleusercontent.com/a/user_bound_custom-mcp-test123",
			"https://oauth-redirect.googleusercontent.com/a/user_bound_custom-mcp-test123",
		];
		const geminiRedirectUri = geminiRedirectUris[2] as string;

		const registration = await handler(
			registerRequest({
				client_name: "Google",
				redirect_uris: geminiRedirectUris,
				response_types: ["code"],
				grant_types: ["authorization_code", "refresh_token"],
				token_endpoint_auth_method: "client_secret_post",
			}),
			env,
			testExecutionContext,
		);
		expect(registration.status).toBe(201);
		const client = (await registration.json()) as {
			client_id: string;
			client_secret?: string;
		};
		expect(client.client_id).toBeTruthy();
		expect(client.client_secret).toBeTruthy();

		const { verifier, challenge } = await createPkcePair();
		const authorizeUrl = new URL("https://mcp.hevy-mcp.dev/authorize");
		authorizeUrl.searchParams.set("response_type", "code");
		authorizeUrl.searchParams.set("client_id", client.client_id);
		authorizeUrl.searchParams.set("redirect_uri", geminiRedirectUri);
		authorizeUrl.searchParams.set("scope", "mcp");
		authorizeUrl.searchParams.set("resource", OAUTH_RESOURCE);
		authorizeUrl.searchParams.set("code_challenge", challenge);
		authorizeUrl.searchParams.set("code_challenge_method", "S256");
		authorizeUrl.searchParams.set("state", "");

		const consent = await handler(
			new Request(authorizeUrl),
			env,
			testExecutionContext,
		);
		expect(consent.status).toBe(200);
		const consentHtml = await consent.text();
		expect(consentHtml).toContain("calling itself <strong>Google</strong>");
		expect(consentHtml).toContain(
			"redirected to <strong>oauth-redirect.googleusercontent.com</strong>",
		);
		const encodedRequest = /name="oauth_request" value="([^"]+)"/.exec(
			consentHtml,
		)?.[1];
		expect(encodedRequest).toBeTruthy();

		const approval = await handler(
			new Request("https://mcp.hevy-mcp.dev/authorize", {
				method: "POST",
				headers: { origin: "https://mcp.hevy-mcp.dev" },
				body: new URLSearchParams({
					oauth_request: encodedRequest as string,
					hevy_api_key: "gemini-users-hevy-api-key",
				}),
			}),
			env,
			testExecutionContext,
		);
		expect(approval.status).toBe(302);
		const redirect = new URL(approval.headers.get("location") as string);
		expect(redirect.origin + redirect.pathname).toBe(geminiRedirectUri);
		const code = redirect.searchParams.get("code");
		expect(code).toBeTruthy();

		const tokenResult = await handler(
			tokenPostRequest({
				grant_type: "authorization_code",
				code: code as string,
				redirect_uri: geminiRedirectUri,
				client_id: client.client_id,
				client_secret: client.client_secret as string,
				code_verifier: verifier,
				resource: OAUTH_RESOURCE,
			}),
			env,
			testExecutionContext,
		);
		expect(tokenResult.status).toBe(200);
		const tokens = (await tokenResult.json()) as {
			access_token: string;
			refresh_token?: string;
		};
		expect(hasOAuthAccessTokenFormat(tokens.access_token)).toBe(true);
		expect(tokens.refresh_token).toBeTruthy();

		const mcpResult = await handler(
			jsonPostRequest(
				initializeBody,
				{
					...mcpHeaders,
					authorization: `Bearer ${tokens.access_token}`,
				},
				OAUTH_RESOURCE,
			),
			env,
			testExecutionContext,
		);
		expect(mcpResult.status).toBe(200);
		expect(await parseMcpResponse(mcpResult)).toMatchObject({ id: 1 });
		expect(requestClients).toEqual(["gemini-users-hevy-api-key"]);

		const refreshResult = await handler(
			tokenPostRequest({
				grant_type: "refresh_token",
				refresh_token: tokens.refresh_token as string,
				client_id: client.client_id,
				client_secret: client.client_secret as string,
			}),
			env,
			testExecutionContext,
		);
		expect(refreshResult.status).toBe(200);
	});

	it("returns actionable guidance and logs invalid_client_id for an expired Gemini client registration", async () => {
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
		const { handler, env } = createHandlerWithEnv();
		const { challenge } = await createPkcePair();
		const authorizeUrl = new URL("https://mcp.hevy-mcp.dev/authorize");
		authorizeUrl.searchParams.set("response_type", "code");
		authorizeUrl.searchParams.set("client_id", "ExpiredClientId1");
		authorizeUrl.searchParams.set(
			"redirect_uri",
			"https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-legacy-mcp_hevy-mcp_dev",
		);
		authorizeUrl.searchParams.set("scope", "mcp");
		authorizeUrl.searchParams.set("resource", OAUTH_RESOURCE);
		authorizeUrl.searchParams.set("code_challenge", challenge);
		authorizeUrl.searchParams.set("code_challenge_method", "S256");
		authorizeUrl.searchParams.set("state", "");

		const result = await handler(
			new Request(authorizeUrl),
			env,
			testExecutionContext,
		);
		expect(result.status).toBe(400);
		const body = await result.text();
		expect(body).toContain("Unknown or expired OAuth client registration.");
		expect(body).toContain("Remove and re-add");
		expect(warnSpy).toHaveBeenCalledWith(
			expect.objectContaining({
				event: "worker.oauth_authorize_rejected",
				context: "oauth-authorize-parse",
				reason: "invalid_client_id",
				errorCode: "invalid_request",
			}),
		);
		expect(JSON.stringify(warnSpy.mock.calls)).not.toContain(
			"ExpiredClientId1",
		);
		warnSpy.mockRestore();
	});
});
