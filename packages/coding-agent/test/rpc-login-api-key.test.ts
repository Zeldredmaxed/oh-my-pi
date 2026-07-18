import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import {
	createRpcLoginCallbacks,
	type PendingExtensionRequest,
	type RpcExtensionUIResponse,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { Snowflake } from "@oh-my-pi/pi-utils";

type Frame = { type?: string; method?: string; id?: string; url?: string; targetId?: string };

async function waitFor<T>(fn: () => T | undefined, timeoutMs = 2000): Promise<T> {
	const start = Date.now();
	while (Date.now() - start < timeoutMs) {
		const value = fn();
		if (value !== undefined) return value;
		await new Promise(resolve => setTimeout(resolve, 5));
	}
	throw new Error("waitFor timed out");
}

describe("RPC login for API-key-paste providers", () => {
	let tempDir: string;
	let authStorage: AuthStorage;
	let frames: Frame[];
	let pending: Map<string, PendingExtensionRequest>;

	const okFetch: FetchImpl = async () =>
		new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });

	beforeEach(async () => {
		tempDir = path.join(os.tmpdir(), `pi-test-rpc-login-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
		authStorage = await AuthStorage.create(path.join(tempDir, "testauth.db"));
		frames = [];
		pending = new Map();
	});

	afterEach(() => {
		authStorage.close();
		if (tempDir && fs.existsSync(tempDir)) {
			// Best effort: on Windows the sqlite handle can outlive close() briefly (EBUSY).
			try {
				fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
			} catch {}
		}
	});

	function callbacks(promptTimeoutMs?: number) {
		return {
			...createRpcLoginCallbacks("openrouter", pending, frame => frames.push(frame as Frame), promptTimeoutMs),
			fetch: okFetch,
		};
	}

	function respond(response: RpcExtensionUIResponse): void {
		// Mirrors the rpc-mode stdin loop: route extension_ui_response to the waiter.
		pending.get(response.id)?.resolve(response);
	}

	test("emits input request after auth URL, paste settles the login", async () => {
		const loginPromise = authStorage.login("openrouter", callbacks());

		const inputFrame = await waitFor(() =>
			frames.find(f => f.type === "extension_ui_request" && f.method === "input"),
		);
		const openUrlIndex = frames.findIndex(f => f.method === "open_url");
		expect(openUrlIndex).toBeGreaterThanOrEqual(0);
		expect(openUrlIndex).toBeLessThan(frames.indexOf(inputFrame));

		respond({ type: "extension_ui_response", id: inputFrame.id as string, value: "sk-or-test" });
		await loginPromise;

		expect(authStorage.get("openrouter")).toEqual({ type: "api_key", key: "sk-or-test" });
		expect(pending.size).toBe(0);
	});

	test("cancel settles the login RPC with an error", async () => {
		const loginPromise = authStorage.login("openrouter", callbacks());

		const inputFrame = await waitFor(() =>
			frames.find(f => f.type === "extension_ui_request" && f.method === "input"),
		);
		respond({ type: "extension_ui_response", id: inputFrame.id as string, cancelled: true });

		await expect(loginPromise).rejects.toThrow(/cancelled or timed out/);
		expect(pending.size).toBe(0);
	});

	test("prompt timeout settles the login RPC with an error and tells the host to close the dialog", async () => {
		const loginPromise = authStorage.login("openrouter", callbacks(30));

		const inputFrame = await waitFor(() =>
			frames.find(f => f.type === "extension_ui_request" && f.method === "input"),
		);
		await expect(loginPromise).rejects.toThrow(/cancelled or timed out/);
		const cancelFrame = frames.find(f => f.method === "cancel");
		expect(cancelFrame?.targetId).toBe(inputFrame.id);
		expect(pending.size).toBe(0);
	});

	test("OAuth-style flows are untouched: onAuth-only login emits no input request", async () => {
		const cb = createRpcLoginCallbacks("fake-oauth", pending, frame => frames.push(frame as Frame));
		cb.onAuth({ url: "https://example.com/oauth" });

		expect(frames.filter(f => f.method === "open_url")).toHaveLength(1);
		expect(frames.filter(f => f.method === "input")).toHaveLength(0);
		expect(pending.size).toBe(0);
	});

	test("onManualCodeInput never settles, so the OAuth callback-server race still blocks on it", async () => {
		const cb = createRpcLoginCallbacks("fake-oauth", pending, frame => frames.push(frame as Frame));
		const winner = await Promise.race([
			cb.onManualCodeInput().then(() => "manual"),
			new Promise<string>(resolve => setTimeout(() => resolve("callback-server"), 50)),
		]);
		expect(winner).toBe("callback-server");
		expect(frames).toHaveLength(0);
	});
});
