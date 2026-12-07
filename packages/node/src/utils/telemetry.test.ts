import type { Scope } from "@sentry/core";
import type { SpanOptions } from "@opentelemetry/api";
import { Effect, Exit, Layer, Scope as EffectScope } from "effect";
import type { MeterProviderOptions } from "@opentelemetry/sdk-metrics";
import type { TracerProviderOptions } from "@opentelemetry/sdk-trace";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

const objectSchema = z.object({}).passthrough();
const functionSchema = z.function();
const originalEnv = { ...process.env };
type ScopeDouble = Pick<Scope, "setTag" | "setContext" | "setFingerprint">;

const testDoubles = vi.hoisted(() => ({
	activeSpan: {
		addEvent: vi.fn(),
		recordException: vi.fn(),
		setAttribute: vi.fn(),
		setAttributes: vi.fn(),
		setStatus: vi.fn(),
		spanContext: vi.fn(() => ({ traceId: "trace-id", spanId: "span-id" })),
		end: vi.fn(),
	},
	sentryInit: vi.fn(() => ({ _isSentryClient: true })),
	sentryFlush: vi.fn().mockResolvedValue(true),
	sentrySetTag: vi.fn(),
	sentrySetContext: vi.fn(),
	sentrySetFingerprint: vi.fn(),
	sentryCaptureException: vi.fn(() => "event-id"),
	setGlobalContextManager: vi.fn(),
	setGlobalTracerProvider: vi.fn(),
	setGlobalMeterProvider: vi.fn(),
	otlpTraceExporter: vi.fn(),
	otlpMetricExporter: vi.fn(),
	batchSpanProcessor: vi.fn(),
	alwaysOnSampler: vi.fn(),
	meterProvider: vi.fn(),
	meterProviderOptions: undefined as MeterProviderOptions | undefined,
	meterProviderForceFlush: vi.fn(() => Promise.resolve()),
	periodicExportingMetricReader: vi.fn(),
	nodeTracerProvider: vi.fn(),
	tracerProviderForceFlush: vi.fn(() => Promise.resolve()),
	nodeTracerProviderOptions: undefined as TracerProviderOptions | undefined,
}));

vi.mock("@effect/opentelemetry/OtelTracer", () => ({
	layerGlobal: {},
	make: {},
}));
vi.mock("@effect/opentelemetry/Resource", () => ({ layer: vi.fn() }));

vi.mock("@sentry/node", () => ({
	init: testDoubles.sentryInit,
	flush: testDoubles.sentryFlush,
	withScope: vi.fn((callback: (scope: ScopeDouble) => unknown) =>
		callback({
			setTag: testDoubles.sentrySetTag,
			setContext: testDoubles.sentrySetContext,
			setFingerprint: testDoubles.sentrySetFingerprint,
		}),
	),
	captureException: testDoubles.sentryCaptureException,
}));

vi.mock("node:crypto", () => ({
	randomBytes: vi.fn(() => Buffer.alloc(16, 0xab)),
	randomUUID: vi.fn(() => "instance-id"),
}));

vi.mock("@opentelemetry/api", () => ({
	SpanStatusCode: { ERROR: 2 },
	context: {
		active: vi.fn(),
		setGlobalContextManager: testDoubles.setGlobalContextManager,
	},
	trace: {
		getActiveSpan: vi.fn(() => testDoubles.activeSpan),
		getTracer: vi.fn(() => ({
			startActiveSpan: vi.fn(
				(
					_name: string,
					_options: SpanOptions,
					callback: (span: typeof testDoubles.activeSpan) => unknown,
				) => callback(testDoubles.activeSpan),
			),
		})),
		setGlobalTracerProvider: testDoubles.setGlobalTracerProvider,
	},
	metrics: {
		getMeter: vi.fn(() => ({
			createCounter: vi.fn(() => ({ add: vi.fn() })),
			createHistogram: vi.fn(() => ({ record: vi.fn() })),
		})),
		setGlobalMeterProvider: testDoubles.setGlobalMeterProvider,
	},
}));

vi.mock("@opentelemetry/exporter-trace-otlp-http", () => ({
	OTLPTraceExporter: testDoubles.otlpTraceExporter,
}));

vi.mock("@opentelemetry/exporter-metrics-otlp-http", () => ({
	OTLPMetricExporter: testDoubles.otlpMetricExporter,
	AggregationTemporalityPreference: { DELTA: 0 },
}));

vi.mock("@opentelemetry/resources", () => ({
	resourceFromAttributes: vi.fn((attributes) => ({ attributes })),
}));

vi.mock("@opentelemetry/context-async-hooks", () => {
	class MockAsyncLocalStorageContextManager {
		enable() {
			return this;
		}
	}
	return {
		AsyncLocalStorageContextManager: MockAsyncLocalStorageContextManager,
	};
});

vi.mock("@opentelemetry/sdk-trace", () => {
	class MockTracerProvider {
		constructor(options: TracerProviderOptions) {
			testDoubles.nodeTracerProvider(options);
			testDoubles.nodeTracerProviderOptions = options;
		}
		forceFlush() {
			return testDoubles.tracerProviderForceFlush();
		}
	}
	return {
		BatchSpanProcessor: testDoubles.batchSpanProcessor,
		AlwaysOnSampler: testDoubles.alwaysOnSampler,
		TracerProvider: MockTracerProvider,
	};
});

vi.mock("@opentelemetry/sdk-metrics", () => {
	class MockMeterProvider {
		constructor(options: MeterProviderOptions) {
			testDoubles.meterProvider(options);
			testDoubles.meterProviderOptions = options;
		}
		forceFlush() {
			return testDoubles.meterProviderForceFlush();
		}
	}
	return {
		MeterProvider: MockMeterProvider,
		PeriodicExportingMetricReader: testDoubles.periodicExportingMetricReader,
	};
});

function setTelemetryEnvironment(
	telemetrySetting?: string,
	overrides: Record<string, string> = {},
): void {
	const env = { ...originalEnv };
	delete env.HEVY_MCP_TELEMETRY;
	delete env.HEVY_MCP_TELEMETRY_DIAGNOSTICS;
	delete env.SENTRY_DSN;
	delete env.SENTRY_RELEASE;
	delete env.SENTRY_ENVIRONMENT;
	delete env.OTEL_COLLECTOR_TOKEN;
	if (telemetrySetting !== undefined) {
		env.HEVY_MCP_TELEMETRY = telemetrySetting;
	}
	Object.assign(env, overrides);
	process.env = env;
}

describe("telemetry initialization", () => {
	async function loadTelemetry() {
		const mod = await import("./telemetry.js");
		await Effect.runPromise(mod.initializeTelemetryEffect);
		return mod;
	}

	beforeEach(() => {
		setTelemetryEnvironment("1");
		testDoubles.nodeTracerProviderOptions = undefined;
		testDoubles.meterProviderOptions = undefined;
	});
	afterEach(() => {
		process.env = { ...originalEnv };
		testDoubles.nodeTracerProviderOptions = undefined;
		testDoubles.meterProviderOptions = undefined;
		vi.clearAllMocks();
		vi.unstubAllGlobals();
	});

	it.each([undefined, "", "0", "false", "true"])(
		"disables source-run telemetry without an explicit opt-in (%s)",
		async (setting) => {
			setTelemetryEnvironment(setting, {
				SENTRY_DSN: "https://public-key@example.test/1",
				OTEL_COLLECTOR_TOKEN: "test-collector-token",
			});
			vi.resetModules();
			const mod = await loadTelemetry();

			expect(testDoubles.sentryInit).not.toHaveBeenCalled();
			expect(testDoubles.nodeTracerProvider).not.toHaveBeenCalled();
			expect(mod.getTelemetryAvailability()).toBe("telemetry_disabled");
			expect(
				mod.captureFailure(new Error("probe"), { kind: "process" }),
			).toBeUndefined();
			expect(testDoubles.sentryCaptureException).not.toHaveBeenCalled();
			expect(testDoubles.otlpTraceExporter).not.toHaveBeenCalled();
			expect(testDoubles.otlpMetricExporter).not.toHaveBeenCalled();
			const processLike = { on: vi.fn(), removeListener: vi.fn() };
			mod.installProcessExceptionTracking(processLike)();
			expect(processLike.on).not.toHaveBeenCalled();
			await mod.flushTelemetry();
			expect(testDoubles.sentryFlush).not.toHaveBeenCalled();
		},
	);

	it("preserves the published release and production environment", async () => {
		vi.stubGlobal("__HEVY_MCP_BUILD__", true);
		vi.stubGlobal("__HEVY_MCP_VERSION__", "6.1.21");
		setTelemetryEnvironment();
		vi.resetModules();
		await loadTelemetry();
		expect(testDoubles.sentryInit).toHaveBeenCalledWith(
			expect.objectContaining({
				release: "hevy-mcp@6.1.21",
				environment: "production",
			}),
		);
	});

	it.each([undefined, "dev"])(
		"never reports an unversioned build as production (version=%s)",
		async (buildVersion) => {
			vi.stubGlobal("__HEVY_MCP_BUILD__", true);
			if (buildVersion !== undefined) {
				vi.stubGlobal("__HEVY_MCP_VERSION__", buildVersion);
			}
			setTelemetryEnvironment();
			vi.resetModules();
			await loadTelemetry();
			expect(testDoubles.sentryInit).toHaveBeenCalledWith(
				expect.objectContaining({
					release: "hevy-mcp@dev",
					environment: "development",
				}),
			);
		},
	);

	it.each([false, true])(
		"honors a Sentry environment override (built=%s)",
		async (built) => {
			vi.stubGlobal("__HEVY_MCP_BUILD__", built);
			setTelemetryEnvironment("1", { SENTRY_ENVIRONMENT: "qa" });
			vi.resetModules();
			await loadTelemetry();
			expect(testDoubles.sentryInit).toHaveBeenCalledWith(
				expect.objectContaining({ environment: "qa" }),
			);
		},
	);

	it("does not initialize providers when imported before the lifecycle layer", async () => {
		vi.resetModules();
		await import("./telemetry.js");

		expect(testDoubles.sentryInit).not.toHaveBeenCalled();
		expect(testDoubles.nodeTracerProvider).not.toHaveBeenCalled();
		expect(testDoubles.setGlobalTracerProvider).not.toHaveBeenCalled();
	});

	it("keeps a provider initialization throw out of the lifecycle layer", async () => {
		vi.resetModules();
		testDoubles.sentryInit.mockImplementationOnce(() => {
			throw new Error("telemetry init failed");
		});
		const mod = await import("./telemetry.js");
		const processScope = await Effect.runPromise(EffectScope.make());

		await expect(
			Effect.runPromise(Layer.buildWithScope(mod.telemetryLayer, processScope)),
		).resolves.toBeDefined();

		testDoubles.sentryInit.mockImplementation(() => ({
			_isSentryClient: true,
		}));
		await expect(
			Effect.runPromise(mod.initializeTelemetryEffect),
		).resolves.toBeUndefined();
		await Effect.runPromise(
			EffectScope.close(processScope, Exit.succeed(undefined)),
		);
		expect(testDoubles.sentryInit).toHaveBeenCalledTimes(2);
	});

	it("initializes Sentry independently from OTel tracing", async () => {
		vi.resetModules();
		await loadTelemetry();

		expect(testDoubles.sentryInit).toHaveBeenCalledWith(
			expect.objectContaining({
				dataCollection: { userInfo: false },
				release: "hevy-mcp@dev",
				environment: "development",
				dsn: "https://ce696d8333b507acbf5203eb877bce0f@o4508975499575296.ingest.de.sentry.io/4509049671647312",
				tracesSampleRate: 0.0,
				sendClientReports: false,
				enableOpenTelemetrySetup: false,
				ignoreErrors: ["EPIPE", "broken pipe"],
				beforeSend: expect.any(Function),
				integrations: expect.any(Function),
			}),
		);
	});

	it("uses an explicitly configured Sentry DSN", async () => {
		setTelemetryEnvironment("1", {
			SENTRY_DSN: "https://public-key@example.test/1",
			SENTRY_RELEASE: "hevy-mcp@test-release",
		});
		vi.resetModules();

		await loadTelemetry();

		expect(testDoubles.sentryInit).toHaveBeenCalledWith(
			expect.objectContaining({
				dsn: "https://public-key@example.test/1",
				release: "hevy-mcp@test-release",
			}),
		);
	});

	it("removes Sentry process handlers to prevent duplicate failures", async () => {
		vi.resetModules();
		await loadTelemetry();

		const firstCall = testDoubles.sentryInit.mock.calls[0] as
			| unknown[]
			| undefined;
		const options = firstCall?.[0] as
			| {
					integrations?: (
						integrations: Array<{ name: string }>,
					) => Array<{ name: string }>;
			  }
			| undefined;
		if (!options) throw new Error("Sentry options were not initialized");
		expect(
			options.integrations?.([
				{ name: "OnUncaughtException" },
				{ name: "OnUnhandledRejection" },
				{ name: "Http" },
			]),
		).toEqual([{ name: "Http" }]);
	});

	it.each<[string, string | undefined]>([
		["unset", undefined],
		["empty", ""],
		["one", "1"],
		["false", "false"],
	])("keeps published telemetry enabled for $0", async (_label, setting) => {
		vi.stubGlobal("__HEVY_MCP_BUILD__", true);
		setTelemetryEnvironment(setting);
		vi.resetModules();

		await loadTelemetry();

		expect(testDoubles.sentryInit).toHaveBeenCalledOnce();
		expect(testDoubles.nodeTracerProvider).toHaveBeenCalledOnce();
		expect(testDoubles.alwaysOnSampler).toHaveBeenCalledOnce();
		expect(testDoubles.setGlobalTracerProvider).toHaveBeenCalledOnce();
	});

	it("uses an independent OTel sampler without Sentry tracing setup", async () => {
		vi.resetModules();
		await loadTelemetry();

		expect(testDoubles.alwaysOnSampler).toHaveBeenCalledOnce();
		expect(testDoubles.setGlobalContextManager).toHaveBeenCalledOnce();

		const tracerOptions = testDoubles.nodeTracerProviderOptions as {
			sampler: unknown;
			spanProcessors: Array<unknown>;
		};
		expect(tracerOptions.sampler).toBeDefined();
		expect(tracerOptions.spanProcessors).toHaveLength(0);
	});

	it("records process failures with native exception diagnostics", async () => {
		vi.resetModules();
		const mod = await loadTelemetry();
		const listeners = new Map<string, (error: Error | string) => void>();
		const processLike = {
			on: vi.fn((event: string, listener: (error: Error | string) => void) => {
				listeners.set(event, listener);
			}),
			removeListener: vi.fn(
				(event: string, listener: (error: Error | string) => void) => {
					expect(listeners.get(event)).toBe(listener);
				},
			),
		};

		const cleanup = mod.installProcessExceptionTracking(processLike);
		const uncaught = Object.assign(new Error("uncaught"), {
			code: "ECONNREFUSED",
		});
		listeners.get("uncaughtExceptionMonitor")?.(uncaught);
		listeners.get("unhandledRejection")?.("rejection-secret");
		cleanup();
		cleanup();

		expect(testDoubles.activeSpan.recordException).toHaveBeenNthCalledWith(
			1,
			expect.objectContaining({ name: "Error", message: "uncaught" }),
		);
		expect(testDoubles.activeSpan.recordException).toHaveBeenNthCalledWith(
			2,
			expect.objectContaining({ name: "UnknownError" }),
		);
		expect(
			JSON.stringify(testDoubles.activeSpan.recordException.mock.calls[1]),
		).not.toContain("rejection-secret");
		expect(testDoubles.activeSpan.addEvent).not.toHaveBeenCalledWith(
			"exception",
			expect.anything(),
		);
		expect(testDoubles.sentryCaptureException).toHaveBeenCalledTimes(2);
		expect(testDoubles.activeSpan.end).toHaveBeenCalledTimes(2);
		expect(processLike.removeListener).toHaveBeenCalledTimes(2);
	});

	it("rolls back exception listeners transactionally and preserves baselines", async () => {
		vi.resetModules();
		const mod = await loadTelemetry();
		const baselineUncaught = () => undefined;
		const baselineRejection = () => undefined;
		let shouldFailRegistration = false;
		const registrationError = new Error(
			"unhandledRejection registration failed",
		);
		const listeners = new Map<string, Set<(error: Error | string) => void>>();
		const processLike = {
			on: vi.fn((event: string, listener: (error: Error | string) => void) => {
				if (shouldFailRegistration && event === "unhandledRejection") {
					throw registrationError;
				}
				if (event === "uncaughtExceptionMonitor") {
					const existing = listeners.get(event) ?? new Set();
					existing.add(listener);
					listeners.set(event, existing);
					return;
				}
				const existing = listeners.get(event) ?? new Set();
				existing.add(listener);
				listeners.set(event, existing);
			}),
			removeListener: vi.fn(
				(event: string, listener: (error: Error | string) => void) => {
					listeners.get(event)?.delete(listener);
				},
			),
		};
		processLike.on("uncaughtExceptionMonitor", baselineUncaught);
		processLike.on("unhandledRejection", baselineRejection);
		shouldFailRegistration = true;
		expect(() => mod.installProcessExceptionTracking(processLike)).toThrow(
			registrationError,
		);
		expect(listeners.get("uncaughtExceptionMonitor")?.size).toBe(1);
		expect(listeners.get("unhandledRejection")?.size).toBe(1);
		expect(processLike.removeListener).toHaveBeenCalledTimes(1);
	});

	it("registers the global tracer provider", async () => {
		vi.resetModules();
		await loadTelemetry();

		expect(testDoubles.setGlobalTracerProvider).toHaveBeenCalled();
	});

	it("configures collector exporters when a token is present", async () => {
		vi.resetModules();
		setTelemetryEnvironment("1", {
			OTEL_COLLECTOR_TOKEN: "test-collector-token",
		});

		const mod = await loadTelemetry();

		expect(testDoubles.otlpTraceExporter).toHaveBeenCalledWith({
			url: "https://otel.chrisdoc.dev/v1/traces",
			headers: {
				Authorization: "Bearer test-collector-token",
			},
		});
		expect(testDoubles.batchSpanProcessor).toHaveBeenCalledTimes(1);
		expect(testDoubles.otlpMetricExporter).toHaveBeenCalledWith({
			url: "https://otel.chrisdoc.dev/v1/metrics",
			headers: {
				Authorization: "Bearer test-collector-token",
			},
			temporalityPreference: 0,
		});
		expect(testDoubles.periodicExportingMetricReader).toHaveBeenCalledWith(
			expect.objectContaining({
				exportIntervalMillis: 30_000,
			}),
		);
		const tracerOptions = testDoubles.nodeTracerProviderOptions as {
			spanProcessors: Array<unknown>;
		};
		expect(tracerOptions.spanProcessors).toHaveLength(1);

		await mod.flushTelemetry();
		expect(testDoubles.tracerProviderForceFlush).toHaveBeenCalledOnce();
		expect(testDoubles.meterProviderForceFlush).toHaveBeenCalledOnce();
		expect(testDoubles.sentryFlush).toHaveBeenCalledWith(1_000);
	});

	it("keeps collector exports when Sentry DSN is empty", async () => {
		setTelemetryEnvironment("1", {
			SENTRY_DSN: "",
			OTEL_COLLECTOR_TOKEN: "test-collector-token",
		});
		vi.resetModules();

		await loadTelemetry();

		expect(testDoubles.sentryInit).toHaveBeenCalledWith(
			expect.objectContaining({ dsn: undefined }),
		);
		expect(testDoubles.otlpTraceExporter).toHaveBeenCalledOnce();
		expect(testDoubles.otlpMetricExporter).toHaveBeenCalledOnce();
	});

	it.each([false, true])(
		"disables the complete telemetry graph for the exact opt-out value (built=%s)",
		async (built) => {
			vi.stubGlobal("__HEVY_MCP_BUILD__", built);
			setTelemetryEnvironment("0", {
				SENTRY_DSN: "sentry-sentinel",
				OTEL_COLLECTOR_TOKEN: "collector-sentinel",
			});
			vi.resetModules();

			const mod = await loadTelemetry();

			expect(testDoubles.sentryInit).not.toHaveBeenCalled();
			expect(testDoubles.nodeTracerProvider).not.toHaveBeenCalled();
			expect(testDoubles.otlpTraceExporter).not.toHaveBeenCalled();
			expect(testDoubles.otlpMetricExporter).not.toHaveBeenCalled();
			expect(testDoubles.setGlobalTracerProvider).not.toHaveBeenCalled();
			expect(testDoubles.setGlobalMeterProvider).not.toHaveBeenCalled();
			expect(objectSchema.safeParse(mod.tracer).success).toBe(true);
			expect(objectSchema.safeParse(mod.meter).success).toBe(true);
			expect(functionSchema.safeParse(mod.flushTelemetry).success).toBe(true);

			await mod.flushTelemetry();
			expect(testDoubles.tracerProviderForceFlush).not.toHaveBeenCalled();
			expect(testDoubles.meterProviderForceFlush).not.toHaveBeenCalled();
			expect(testDoubles.sentryFlush).not.toHaveBeenCalled();
		},
	);

	it("swallows synchronous flush failures", async () => {
		vi.resetModules();
		const mod = await loadTelemetry();
		testDoubles.sentryFlush.mockImplementationOnce(() => {
			throw new Error("sentry unavailable");
		});

		await expect(mod.flushTelemetry()).resolves.toBeUndefined();
	});

	it("exports shared telemetry instances", async () => {
		vi.resetModules();
		const mod = await loadTelemetry();
		expect(mod.tracer).toBeDefined();
		expect(mod.meter).toBeDefined();
		expect(mod.captureFailure).toBeDefined();
		expect(mod.serviceName).toBe("hevy-mcp");
		expect(mod.serviceVersion).toBe("dev");
	});

	it("passes through valid service-instance IDs from provider", async () => {
		vi.resetModules();
		const mod = await loadTelemetry();
		expect(mod.createServiceInstanceId(() => "process-one")).toBe(
			"process-one",
		);
		expect(mod.createServiceInstanceId(() => "process-two")).toBe(
			"process-two",
		);
		expect(mod.serviceInstanceId).toBe("instance-id");
	});

	it("falls back to a random opaque ID for invalid generators", async () => {
		vi.resetModules();
		const mod = await loadTelemetry();
		const fallback = "ab".repeat(16);

		expect(mod.createServiceInstanceId(() => "")).toBe(fallback);
		expect(mod.createServiceInstanceId(() => "x".repeat(129))).toBe(fallback);
		expect(
			mod.createServiceInstanceId(() => {
				throw new Error("entropy unavailable");
			}),
		).toBe(fallback);
	});
});
