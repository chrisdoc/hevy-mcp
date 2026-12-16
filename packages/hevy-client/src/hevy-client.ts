import type { HevyClient } from "./hevy-client-contract.js";
import { createClient as createKubbClient } from "./hevy-client-kubb.js";
import type { HevyAuthScheme, HevyClientOptions } from "./hevy-client-kubb.js";
import { NATIVE_REQUEST_EFFECT } from "./internal-request-effect.js";

export type { HevyClient } from "./hevy-client-contract.js";
export type { HevyAuthScheme, HevyClientOptions };
export type { HevyRequestOptions } from "./execution.js";
export type { HevyOperationSafety } from "./execution.js";

interface CreateHevyClientBaseOptions extends HevyClientOptions {
	baseUrl?: string;
}

/**
 * Authenticate with either a personal Hevy API key (`api-key` header) or an
 * OAuth access token issued to a Hevy OAuth app (`Authorization: Bearer`).
 */
export type CreateHevyClientOptions = CreateHevyClientBaseOptions &
	(
		| { apiKey: string; accessToken?: undefined }
		| { accessToken: string; apiKey?: undefined }
	);

export function createHevyClient({
	apiKey,
	accessToken,
	baseUrl,
	...options
}: CreateHevyClientOptions): HevyClient {
	const credential = accessToken ?? apiKey ?? "";
	const authScheme: HevyAuthScheme =
		accessToken === undefined ? "api-key" : "bearer";
	const { client, requestEffect } = createKubbClient(credential, baseUrl, {
		...options,
		authScheme,
	});
	Object.defineProperty(client, NATIVE_REQUEST_EFFECT, {
		configurable: false,
		enumerable: false,
		value: requestEffect,
		writable: false,
	});
	return client;
}
