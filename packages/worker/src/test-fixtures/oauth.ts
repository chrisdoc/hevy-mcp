/// <reference types="@cloudflare/workers-types" />

import { vi } from "vitest";
import { z } from "zod";
import type { HevyClient } from "@hevy-mcp/hevy-client";
import { initializeMessage, jsonPostRequest } from "./mcp.js";

/** Shared fixtures for the Worker's OAuth tests. */

export const OAUTH_RESOURCE = "https://mcp.hevy-mcp.dev/mcp";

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

export function createTestExecutionContext() {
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

const stringSchema = z.string();

type MemoryGetOptions = { readonly type?: string };

function isString(
	value: string | MemoryGetOptions | undefined,
): value is string {
	return stringSchema.safeParse(value).success;
}

export function createMockClient(
	overrides: Partial<HevyClient> = {},
): HevyClient {
	return {
		getUserInfo: vi.fn().mockResolvedValue({ data: { id: "user" } }),
		...overrides,
	} as HevyClient;
}

export function tokenPostRequest(fields: Record<string, string>): Request {
	return new Request("https://worker.example/token", {
		method: "POST",
		body: new URLSearchParams(fields),
	});
}

export function registerRequest(
	body: Parameters<typeof jsonPostRequest>[0],
	headers: RequestInit["headers"] = { "content-type": "application/json" },
): Request {
	return jsonPostRequest(body, headers, "https://worker.example/register");
}

interface MemoryKVEntry {
	value: string;
}

export function createMemoryKV() {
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

export async function createPkcePair() {
	const verifier = base64UrlEncode(crypto.getRandomValues(new Uint8Array(32)));
	const challenge = base64UrlEncode(
		new Uint8Array(
			await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
		),
	);
	return { verifier, challenge };
}

export const initializeBody = initializeMessage(1, "oauth-test");

export const mcpHeaders = {
	accept: "application/json, text/event-stream",
	"content-type": "application/json",
};
