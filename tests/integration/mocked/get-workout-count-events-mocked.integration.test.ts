import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { Client, type JSONObject } from "@modelcontextprotocol/client";
import nock from "nock";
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
import { registerHevyTools } from "../../../packages/core/src/tools/register.js";
import { createToolRuntime } from "../../../packages/core/src/tools/tool-runtime.js";
import { createHevyClient } from "../../../packages/hevy-client/src/hevy-client.js";
import { createIntegrationCatalog } from "../catalog-fixture.js";

const HEVY_API_BASEURL = "https://api.hevyapp.com";
const MOCK_HEVY_API_KEY = "mock-hevy-api-key";

function getApiScope() {
	return nock(HEVY_API_BASEURL, {
		reqheaders: {
			"api-key": MOCK_HEVY_API_KEY,
		},
	});
}

async function callTool(client: Client, name: string, arguments_: JSONObject) {
	const result = await client.request({
		method: "tools/call",
		params: {
			name,
			arguments: arguments_,
		},
	});

	const firstContent = result.content[0];
	if (!firstContent || firstContent.type !== "text") {
		throw new Error("Expected text content in MCP tool response");
	}

	return {
		isError: result.isError,
		text: firstContent.text,
		structuredContent: result.structuredContent,
	};
}

describe("Hevy MCP workout detail endpoints mocked tests", () => {
	let server: McpServer | null = null;
	let client: Client | null = null;

	beforeAll(() => {
		nock.disableNetConnect();
	});

	beforeEach(async () => {
		server = new McpServer({
			name: "hevy-mcp-workout-detail-test",
			version: "1.0.0",
		});

		const hevyClient = createHevyClient({
			apiKey: MOCK_HEVY_API_KEY,
			baseUrl: HEVY_API_BASEURL,
		});
		const runtime = createToolRuntime({
			client: hevyClient,
			catalog: createIntegrationCatalog(hevyClient),
		});
		registerHevyTools(server, runtime);

		client = new Client({
			name: "hevy-mcp-workout-detail-test-client",
			version: "1.0.0",
		});

		const [clientTransport, serverTransport] =
			InMemoryTransport.createLinkedPair();
		await Promise.all([
			client.connect(clientTransport),
			server.connect(serverTransport),
		]);
	});

	afterEach(async () => {
		if (client) {
			await client.close();
		}
		if (server) {
			await server.close();
		}

		expect(nock.isDone()).toBe(true);
		nock.cleanAll();
	});

	afterAll(() => {
		nock.enableNetConnect();
	});

	it("mocks get-workout-events through MCP transport", async () => {
		if (!client) throw new Error("Client not initialized");

		const consoleErrorSpy = vi
			.spyOn(console, "error")
			.mockImplementation(() => undefined);

		try {
			getApiScope()
				.get("/v1/workouts/events")
				.query(true)
				.reply(200, {
					page: 1,
					page_count: 1,
					events: [
						{
							type: "updated",
							workout: {
								id: "workout-1",
								title: "Updated Workout",
								start_time: "2025-03-27T08:00:00Z",
								end_time: "2025-03-27T08:30:00Z",
								exercises: [],
							},
						},
					],
				});

			const result = await callTool(client, "get-workout-events", {
				page: 1,
				page_size: 5,
				since: "1970-01-01T00:00:00Z",
			});
			const payload = JSON.parse(result.text) as Array<{
				type?: string;
				workout?: { id?: string };
			}>;

			expect(result.isError).toBeFalsy();
			expect(Array.isArray(payload)).toBe(true);
			expect(payload.length).toBeGreaterThan(0);
			expect(payload[0]).toMatchObject({
				type: "updated",
				workout: { id: "workout-1" },
			});
			expect(result.structuredContent).toEqual({
				events: payload,
				page: 1,
				page_count: 1,
				has_next_page: false,
			});
		} finally {
			consoleErrorSpy.mockRestore();
		}
	});

	it("mocks get-workout for a known workout through MCP transport", async () => {
		if (!client) throw new Error("Client not initialized");

		getApiScope().get("/v1/workouts/workout-1").reply(200, {
			id: "workout-1",
			title: "Mock Detail Workout",
			description: "Lower body session",
			start_time: "2025-03-27T07:00:00Z",
			end_time: "2025-03-27T08:00:00Z",
			created_at: "2025-03-27T07:00:00Z",
			updated_at: "2025-03-27T08:00:00Z",
			exercises: [],
		});

		const result = await callTool(client, "get-workout", {
			workout_id: "workout-1",
		});
		const payload = JSON.parse(result.text) as {
			id?: string;
			title?: string;
			duration?: string;
		};

		expect(result.isError).toBeFalsy();
		expect(payload).toMatchObject({
			id: "workout-1",
			title: "Mock Detail Workout",
			duration: "1h 0m 0s",
		});
		expect(result.structuredContent).toEqual({ workout: payload });
	});

	it("returns workout media through tools/list and tools/call", async () => {
		if (!client) throw new Error("Client not initialized");

		const { tools } = await client.listTools();
		const tool = tools.find(({ name }) => name === "get-workout");
		expect(JSON.stringify(tool?.outputSchema)).toContain('"media"');

		const media = [
			{ type: "image", url: "https://example.test/a.jpg" },
			{
				type: "video",
				url: "https://example.test/b.mp4",
				thumbnail_url: "https://example.test/b.jpg",
			},
		];
		getApiScope().get("/v1/workouts/workout-2").reply(200, {
			id: "workout-2",
			start_time: "2025-03-27T07:00:00Z",
			end_time: "2025-03-27T08:00:00Z",
			media,
			exercises: [],
		});

		const result = await callTool(client, "get-workout", {
			workout_id: "workout-2",
		});

		expect(result.isError).toBeFalsy();
		expect(result.structuredContent).toMatchObject({
			workout: { id: "workout-2", media },
		});
		expect(JSON.parse(result.text)).toMatchObject({ media });
	});
});
