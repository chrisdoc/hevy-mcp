import { Effect } from "effect";
import { context, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import {
	InMemorySpanExporter,
	SimpleSpanProcessor,
	TracerProvider,
} from "@opentelemetry/sdk-trace";
import { describe, expect, it } from "vitest";
import { createEffectTracer, getActiveEffectParentSpan } from "./telemetry.js";

describe("Effect tracing bridge", () => {
	it("keeps Effect.fn spans under the active OpenTelemetry span", async () => {
		const exporter = new InMemorySpanExporter();
		const contextManager = new AsyncLocalStorageContextManager().enable();
		context.setGlobalContextManager(contextManager);
		const provider = new TracerProvider({
			spanProcessors: [new SimpleSpanProcessor({ exporter })],
		});
		trace.setGlobalTracerProvider(provider);

		try {
			const effectTracer = await createEffectTracer();
			let parentSpanId: string | undefined;
			const operation = Effect.fn("operations.workouts.create")(function* () {
				return yield* Effect.succeed("created");
			});

			await trace
				.getTracer("hevy-mcp-test")
				.startActiveSpan("mcp.tool.invoke", async (parent) => {
					parentSpanId = parent.spanContext().spanId;
					const parentEffectSpan = getActiveEffectParentSpan();
					if (!parentEffectSpan) {
						throw new Error("Active OpenTelemetry span was not propagated");
					}
					try {
						await Effect.runPromise(
							Effect.withTracer(
								Effect.withParentSpan(operation(), parentEffectSpan),
								effectTracer,
							),
						);
					} finally {
						parent.end();
					}
				});
			await provider.forceFlush();

			const spans = exporter.getFinishedSpans();
			const effectSpan = spans.find(
				(span) => span.name === "operations.workouts.create",
			);
			expect(effectSpan).toBeDefined();
			expect(effectSpan?.parentSpanContext?.spanId).toBe(parentSpanId);
		} finally {
			contextManager.disable();
			context.disable();
			trace.disable();
			await provider.shutdown();
		}
	});
});
