import { afterEach, describe, expect, test, vi } from "bun:test";
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import { OPENAI_HEADERS } from "@oh-my-pi/pi-catalog/wire/codex";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { LiveSessionController, type LiveSessionControllerOptions } from "@oh-my-pi/pi-coding-agent/live/controller";
import {
	buildLiveSessionUpdate,
	buildSessionContextAppend,
	type LiveClientMessage,
} from "@oh-my-pi/pi-coding-agent/live/protocol";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session-events";
import * as liveTransport from "@oh-my-pi/pi-coding-agent/live/transport";
import {
	buildLiveSidebandUrl,
	type LiveEndpoint,
	LiveTransport,
	type LiveTransportOptions,
	liveEndpointCallsUrl,
	liveEndpointSidebandUrl,
	parseLiveEndpointCallId,
	resolveLiveEndpoint,
} from "@oh-my-pi/pi-coding-agent/live/transport";

/** Headers only Codex calls carry besides {@link OPENAI_HEADERS}; a custom endpoint must never see any. */
const CODEX_ONLY_HEADERS = ["x-oai-attestation", "openai-alpha", "x-session-id", "voice-session-id"];

/** Auth storage that fails the test if a custom-endpoint call asks for a Codex login. */
const noCodexLogin = {
	oauth: {
		access: () => {
			throw new Error("a custom live endpoint must not use Codex OAuth");
		},
	},
} as unknown as AuthStorage;

const callbacks = { onEvent: () => {}, onLevels: () => {} };

/** A local OpenAI Realtime WebRTC-shaped server recording what it receives. */
function realtimeServer(
	onMessage?: (type: string, send: (event: object) => void, close: () => void) => void,
	onUpgrade?: (attempt: number) => Promise<Response | undefined> | Response | undefined,
) {
	const calls: Request[] = [];
	const offers: string[] = [];
	const upgrades: Request[] = [];
	const upgradeRequests: Request[] = [];
	const received: LiveClientMessage[][] = [];
	const messages = new WeakMap<object, LiveClientMessage[]>();
	const closed = new WeakMap<object, () => void>();
	const connections: { close: () => void; send: (event: object) => void; closed: Promise<void> }[] = [];
	const message = Promise.withResolvers<string>();
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request, srv) {
			const url = new URL(request.url);
			if (request.method === "POST" && url.pathname === "/v1/realtime/calls") {
				calls.push(request);
				offers.push(await request.text());
				return new Response("v=0 answer", { status: 201, headers: { Location: "/v1/realtime/calls/rtc_local" } });
			}
			if (url.pathname === "/v1/realtime") {
				upgradeRequests.push(request);
				const refusal = await onUpgrade?.(upgradeRequests.length);
				if (refusal) return refusal;
				if (srv.upgrade(request)) {
					upgrades.push(request);
					return undefined;
				}
			}
			return new Response("not found", { status: 404 });
		},
		websocket: {
			open(socket) {
				const batch: LiveClientMessage[] = [];
				received.push(batch);
				messages.set(socket, batch);
				const closure = Promise.withResolvers<void>();
				closed.set(socket, closure.resolve);
				connections.push({
					close: () => socket.close(1012, "restart"),
					send: event => socket.send(JSON.stringify(event)),
					closed: closure.promise,
				});
			},
			close(socket) {
				closed.get(socket)?.();
			},
			message(socket, data) {
				messages.get(socket)!.push(JSON.parse(String(data)));
				message.resolve(String(data));
				onMessage?.(
					JSON.parse(String(data)).type,
					event => socket.send(JSON.stringify(event)),
					() => socket.close(),
				);
			},
		},
	});
	return { server, calls, offers, upgrades, upgradeRequests, received, connections, firstMessage: message.promise };
}

function endpointTransport(
	endpoint: LiveEndpoint,
	options: Partial<Pick<LiveTransportOptions, "callbacks" | "signal">> = {},
): LiveTransport {
	return new LiveTransport({
		authStorage: noCodexLogin,
		endpoint,
		sessionId: "s1",
		instructions: "Be brief.",
		voice: "marin",
		sdpOffer: "v=0 offer",
		callbacks,
		...options,
	});
}

function expectNoCodexHeaders(request: Request): void {
	for (const name of CODEX_ONLY_HEADERS) expect(request.headers.has(name)).toBe(false);
	for (const key in OPENAI_HEADERS) {
		expect(request.headers.has(OPENAI_HEADERS[key as keyof typeof OPENAI_HEADERS])).toBe(false);
	}
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("live endpoint URLs", () => {
	test("hangs the realtime paths off the base, with or without a trailing slash", () => {
		for (const base of ["http://127.0.0.1:8080/v1", "http://127.0.0.1:8080/v1/"]) {
			expect(liveEndpointCallsUrl(base)).toBe("http://127.0.0.1:8080/v1/realtime/calls");
			expect(liveEndpointSidebandUrl(base, "rtc_1")).toBe("ws://127.0.0.1:8080/v1/realtime?call_id=rtc_1");
		}
	});

	test("maps https to wss and keeps the base's query", () => {
		expect(liveEndpointSidebandUrl("https://voice.example.com", "abc")).toBe(
			"wss://voice.example.com/realtime?call_id=abc",
		);
		expect(liveEndpointCallsUrl("https://voice.example.com/openai?api-version=1")).toBe(
			"https://voice.example.com/openai/realtime/calls?api-version=1",
		);
		expect(liveEndpointSidebandUrl("https://voice.example.com/openai?api-version=1", "a b")).toBe(
			"wss://voice.example.com/openai/realtime?api-version=1&call_id=a+b",
		);
	});

	test("takes the call ID from the Location header's last path segment", () => {
		expect(parseLiveEndpointCallId("/v1/realtime/calls/rtc_abc")).toBe("rtc_abc");
		expect(parseLiveEndpointCallId("http://127.0.0.1:8080/v1/realtime/calls/call-9/?x=1")).toBe("call-9");
		expect(parseLiveEndpointCallId(null)).toBeUndefined();
		expect(parseLiveEndpointCallId("/")).toBeUndefined();
	});

	test("leaves the Codex sideband URL unchanged", () => {
		expect(buildLiveSidebandUrl("rtc_1")).toBe("wss://api.openai.com/v1/live/rtc_1");
	});
});

describe("live endpoint credentials", () => {
	test("resolves live.apiKey like other configured secrets", async () => {
		expect(await resolveLiveEndpoint(Settings.isolated())).toBeUndefined();
		expect(await resolveLiveEndpoint(Settings.isolated({ "live.endpoint": "  " }))).toBeUndefined();
		process.env.OMP_LIVE_ENDPOINT_TEST_KEY = "from-env";
		try {
			const settings = Settings.isolated({
				"live.endpoint": " http://127.0.0.1:8080/v1 ",
				"live.apiKey": "OMP_LIVE_ENDPOINT_TEST_KEY",
			});
			expect(await resolveLiveEndpoint(settings)).toEqual({
				baseUrl: "http://127.0.0.1:8080/v1",
				apiKey: "from-env",
			});
		} finally {
			delete process.env.OMP_LIVE_ENDPOINT_TEST_KEY;
		}
		const literal = Settings.isolated({ "live.endpoint": "http://127.0.0.1:8080/v1", "live.apiKey": "sk-local" });
		expect(await resolveLiveEndpoint(literal)).toEqual({ baseUrl: "http://127.0.0.1:8080/v1", apiKey: "sk-local" });
	});
});

describe("live sideband usage", () => {
	test.each(["final", "timeout", "disconnect", "error", "abort"] as const)(
		"retains the right cumulative snapshot on %s",
		async ending => {
			const seen = Promise.withResolvers<void>();
			const requestedClose = Promise.withResolvers<void>();
			const abort = new AbortController();
			const local = realtimeServer((type, send, close) => {
				if (type === "session.update") {
					send({ type: "session.usage.updated", usage: { seconds: 6, active_seconds: 6 } });
					send({ type: "session.usage.updated", usage: { seconds: 10 } });
					send({ type: "session.started", session: { id: "local" } });
				} else if (type === "session.close") {
					requestedClose.resolve();
					switch (ending) {
						case "final":
							send({ type: "session.closed", usage: { seconds: 12, active_seconds: 9, paused_seconds: 3 } });
							send({ type: "session.usage.updated", usage: { seconds: 14 } });
							break;
						case "disconnect":
							close();
							break;
						case "error":
							send({ type: "error", message: "unsupported command" });
							break;
					}
				}
			});
			const transport = endpointTransport(
				{ baseUrl: `http://127.0.0.1:${local.server.port}/v1/`, apiKey: undefined },
				{
					signal: abort.signal,
					callbacks: {
						...callbacks,
						onEvent: event => {
							if (event.type === "session.started") seen.resolve();
						},
					},
				},
			);
			try {
				await transport.connect();
				await seen.promise;
				expect(transport.usage).toEqual({ usage: { seconds: 10 }, final: false });

				const closing = transport.close(true);
				await requestedClose.promise;
				if (ending === "abort") abort.abort();
				await closing;
				expect(transport.usage).toEqual(
					ending === "final"
						? { usage: { seconds: 12, active_seconds: 9, paused_seconds: 3 }, final: true }
						: { usage: { seconds: 10 }, final: false },
				);
			} finally {
				await transport.close();
				local.server.stop(true);
			}
		},
	);
});

describe("live transport on a custom endpoint", () => {
	test.each(["local-key", undefined])("signals bare SDP and configures the sideband (key=%s)", async apiKey => {
		const local = realtimeServer();
		const transport = endpointTransport({ baseUrl: `http://127.0.0.1:${local.server.port}/v1/`, apiKey });
		try {
			await transport.connect();
			expect(transport.sdpAnswer).toBe("v=0 answer");
			expect(local.offers).toEqual(["v=0 offer"]);
			const [call] = local.calls;
			const [upgrade] = local.upgrades;
			expect(call.headers.get("content-type")).toBe("application/sdp");
			expect(new URL(upgrade.url).searchParams.get("call_id")).toBe("rtc_local");
			for (const request of [call, upgrade]) {
				expect(request.headers.get("authorization")).toBe(apiKey ? `Bearer ${apiKey}` : null);
				expectNoCodexHeaders(request);
			}
			expect(JSON.parse(await local.firstMessage)).toEqual(buildLiveSessionUpdate("Be brief.", { voice: "marin" }));
		} finally {
			await transport.close();
			local.server.stop(true);
		}
	});

	test("reconnects the same sideband, resends configuration once, and finishes queued partial context", async () => {
		const reconnecting = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<Response | undefined>();
		const partial = Promise.withResolvers<void>();
		const delivered = Promise.withResolvers<void>();
		const sockets: WebSocket[] = [];
		const send = WebSocket.prototype.send;
		vi.spyOn(WebSocket.prototype, "send").mockImplementation(function (this: WebSocket, data) {
			if (!sockets.includes(this)) sockets.push(this);
			send.call(this, data);
		});
		let appends = 0;
		const errors: string[] = [];
		const local = realtimeServer(
			type => {
				if (type !== "session.context.append") return;
				if (++appends === 1) partial.resolve();
				else delivered.resolve();
			},
			attempt => {
				if (attempt === 2) {
					reconnecting.resolve();
					return gate.promise;
				}
			},
		);
		const transport = endpointTransport(
			{ baseUrl: `http://127.0.0.1:${local.server.port}/v1`, apiKey: "local-key" },
			{
				callbacks: {
					...callbacks,
					onEvent: event => {
						if (event.type === "error") errors.push(event.message);
					},
				},
			},
		);
		try {
			await transport.connect();
			await local.firstMessage;
			await transport.send(buildSessionContextAppend("a".repeat(500), "speakable", false));
			await partial.promise;
			const stale = sockets[0]!;
			// A queued send and both socket failure callbacks share one recovery.
			const queued = transport.send(buildSessionContextAppend("tail", "speakable", true));
			stale.dispatchEvent(new Event("error"));
			stale.dispatchEvent(new CloseEvent("close", { code: 1006 }));
			await reconnecting.promise;
			let settled = false;
			void queued.then(
				() => {
					settled = true;
				},
				() => {
					settled = true;
				},
			);
			await Promise.resolve();
			expect(settled).toBe(false);
			gate.resolve(undefined);
			await queued;
			await delivered.promise;
			expect(local.calls).toHaveLength(1);
			expect(local.upgrades).toHaveLength(2);
			expect(local.upgrades[1]!.url).toBe(local.upgrades[0]!.url);
			expect(local.upgrades[1]!.headers.get("authorization")).toBe("Bearer local-key");
			expect(local.received).toEqual([
				[
					buildLiveSessionUpdate("Be brief.", { voice: "marin" }),
					buildSessionContextAppend("a".repeat(500), "speakable", false),
				],
				[
					buildLiveSessionUpdate("Be brief.", { voice: "marin" }),
					buildSessionContextAppend("tail", "speakable", true),
				],
			]);
			stale.dispatchEvent(
				new MessageEvent("message", {
					data: JSON.stringify({ type: "error", message: "stale socket" }),
				}),
			);
			stale.dispatchEvent(new Event("error"));
			expect(local.upgradeRequests).toHaveLength(2);
			expect(errors).toEqual([]);
		} finally {
			gate.resolve(undefined);
			await transport.close();
			local.server.stop(true);
		}
	}, 2_000);

	test.each(["close", "abort"] as const)("%s during recovery rejects queued sends and cannot resurrect a socket", async ending => {
		const reconnecting = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<Response | undefined>();
		const abort = new AbortController();
		const pendingClosed = Promise.withResolvers<void>();
		const close = WebSocket.prototype.close;
		vi.spyOn(WebSocket.prototype, "close").mockImplementation(function (this: WebSocket, code, reason) {
			if (this.readyState === WebSocket.CONNECTING) {
				this.addEventListener("close", () => pendingClosed.resolve(), { once: true });
			}
			close.call(this, code, reason);
		});
		const errors: string[] = [];
		const local = realtimeServer(undefined, attempt => {
			if (attempt === 2) {
				reconnecting.resolve();
				return gate.promise;
			}
		});
		const transport = endpointTransport(
			{ baseUrl: `http://127.0.0.1:${local.server.port}/v1` },
			{
				signal: abort.signal,
				callbacks: {
					...callbacks,
					onEvent: event => {
						if (event.type === "error") errors.push(event.message);
					},
				},
			},
		);
		try {
			await transport.connect();
			await local.firstMessage;
			local.connections[0]!.close();
			await reconnecting.promise;
			const queued = transport.send(buildSessionContextAppend("must not arrive", "speakable", true));
			const result = queued.then(
				() => undefined,
				error => error,
			);
			if (ending === "abort") abort.abort();
			await transport.close();
			expect(await result).toBeInstanceOf(Error);
			gate.resolve(undefined);
			await pendingClosed.promise;
			expect(local.received.flat().map(message => message.type)).toEqual(["session.update"]);
			expect(local.upgradeRequests).toHaveLength(2);
			expect(errors).toEqual([]);
			await expect(transport.connect()).rejects.toThrow();
		} finally {
			gate.resolve(undefined);
			await transport.close();
			local.server.stop(true);
		}
	});

	test("a final session.closed report suppresses reconnection", async () => {
		const closed = Promise.withResolvers<void>();
		const local = realtimeServer((type, send) => {
			if (type === "session.update") {
				send({ type: "session.closed", usage: { seconds: 1 } });
				closed.resolve();
			}
		});
		const errors: string[] = [];
		const transport = endpointTransport(
			{ baseUrl: `http://127.0.0.1:${local.server.port}/v1` },
			{
				callbacks: {
					...callbacks,
					onEvent: event => {
						if (event.type === "error") errors.push(event.message);
					},
				},
			},
		);
		try {
			await transport.connect();
			await closed.promise;
			await local.connections[0]!.closed;
			expect(local.upgradeRequests).toHaveLength(1);
			expect(transport.usage).toEqual({ usage: { seconds: 1 }, final: true });
			expect(errors).toEqual([]);
			await expect(transport.send(buildSessionContextAppend("too late"))).rejects.toThrow();
		} finally {
			await transport.close();
			local.server.stop(true);
		}
	});

	test("bounds recovery retries and rejects queued sends once the endpoint stays unavailable", async () => {
		const reconnecting = Promise.withResolvers<void>();
		const errors: string[] = [];
		const local = realtimeServer(undefined, attempt => {
			if (attempt > 1) {
				reconnecting.resolve();
				return new Response("unavailable", { status: 503 });
			}
		});
		const transport = endpointTransport(
			{ baseUrl: `http://127.0.0.1:${local.server.port}/v1` },
			{
				callbacks: {
					...callbacks,
					onEvent: event => {
						if (event.type === "error") errors.push(event.message);
					},
				},
			},
		);
		try {
			await transport.connect();
			await local.firstMessage;
			local.connections[0]!.close();
			await reconnecting.promise;
			const result = await transport.send(buildSessionContextAppend("queued")).then(
				() => undefined,
				error => error,
			);
			expect(result).toBeInstanceOf(Error);
			expect(local.upgradeRequests).toHaveLength(6);
			expect(errors).toHaveLength(1);
			expect(local.received.flat().map(message => message.type)).toEqual(["session.update"]);
		} finally {
			await transport.close();
			local.server.stop(true);
		}
	}, 6_000);

	test("refuses a redirect to another origin without sending it the key", async () => {
		const elsewhere = realtimeServer();
		const redirecting = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () =>
				new Response(null, {
					status: 307,
					headers: { Location: `http://127.0.0.1:${elsewhere.server.port}/v1/realtime/calls` },
				}),
		});
		const transport = endpointTransport({ baseUrl: `http://127.0.0.1:${redirecting.port}/v1`, apiKey: "local-key" });
		try {
			await expect(transport.connect()).rejects.toThrow(/redirected \(307\)/);
			expect(elsewhere.calls).toEqual([]);
		} finally {
			await transport.close();
			redirecting.stop(true);
			elsewhere.server.stop(true);
		}
	});
});

describe("custom endpoint controller lifecycle", () => {
	function controllerAt(baseUrl: string) {
		let listener: ((event: AgentSessionEvent) => void) | undefined;
		let subscribed = false;
		const entries: { event?: string; usage?: { seconds: number }; final?: boolean }[] = [];
		const terminals: (Error | undefined)[] = [];
		const ended = Promise.withResolvers<Error | undefined>();
		const delegated = Promise.withResolvers<void>();
		const session = {
			modelRegistry: { authStorage: noCodexLogin },
			model: { provider: "anthropic" },
			settings: Settings.isolated({ "live.endpoint": baseUrl }),
			sessionId: "s1",
			messages: [],
			activeVoiceCall: undefined,
			sessionManager: {
				appendCustomEntry: (_type: string, data: (typeof entries)[number]) => {
					entries.push(data);
					return "";
				},
			},
			subscribe: (callback: (event: AgentSessionEvent) => void) => {
				listener = callback;
				subscribed = true;
				return () => {
					subscribed = false;
				};
			},
			sendCustomMessage: async () => {
				delegated.resolve();
			},
		} as unknown as LiveSessionControllerOptions["session"];
		const controller = new LiveSessionController({
			session,
			extractAssistantText: () => "",
			sdpOffer: "v=0 offer",
			callbacks: {
				onPhase: () => {},
				onLevels: () => {},
				onTranscript: () => {},
				onTerminal: error => {
					terminals.push(error);
					ended.resolve(error);
				},
			},
		});
		return {
			controller,
			session,
			entries,
			terminals,
			ended: ended.promise,
			delegated: delegated.promise,
			subscribed: () => subscribed,
			emit: (event: AgentSessionEvent) => listener!(event),
		};
	}

	test("stopping cancels a pending recovery send before draining the controller queue", async () => {
		const reconnecting = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<Response | undefined>();
		const sending = Promise.withResolvers<void>();
		const originalSend = LiveTransport.prototype.send;
		vi.spyOn(LiveTransport.prototype, "send").mockImplementation(function (this: LiveTransport, message) {
			const result = originalSend.call(this, message);
			if (message.type === "session.state.update") sending.resolve();
			return result;
		});
		const local = realtimeServer(undefined, attempt => {
			if (attempt === 2) {
				reconnecting.resolve();
				return gate.promise;
			}
		});
		const call = controllerAt(`http://127.0.0.1:${local.server.port}/v1`);
		try {
			await call.controller.start();
			await local.firstMessage;
			local.connections[0]!.close();
			await reconnecting.promise;
			call.emit({ type: "agent_start" });
			await sending.promise;
			await call.controller.stop();
			expect(await call.ended).toBeUndefined();
			expect(call.terminals).toEqual([undefined]);
			expect(call.subscribed()).toBe(false);
			expect(local.upgradeRequests).toHaveLength(2);
			expect(local.received.flat().map(message => message.type)).toEqual(["session.update"]);
		} finally {
			gate.resolve(undefined);
			await call.controller.stop();
			local.server.stop(true);
		}
	}, 2_000);

	test("unsolicited session.closed terminates the controller once and records final usage", async () => {
		const local = realtimeServer();
		const call = controllerAt(`http://127.0.0.1:${local.server.port}/v1`);
		try {
			await call.controller.start();
			await local.firstMessage;
			local.connections[0]!.send({
				type: "delegation.created",
				item: { type: "delegation", target: "client", id: "d1", content: [{ type: "input_text", text: "Help" }] },
			});
			await call.delegated;
			expect(call.session.activeVoiceCall).toBeDefined();
			local.connections[0]!.send({ type: "session.closed", usage: { seconds: 9 } });
			expect(await call.ended).toBeUndefined();
			await call.controller.stop();
			await local.connections[0]!.closed;
			expect(call.terminals).toEqual([undefined]);
			expect(call.subscribed()).toBe(false);
			expect(call.session.activeVoiceCall).toBeUndefined();
			expect(call.entries.filter(entry => entry.event === "usage")).toEqual([
				expect.objectContaining({ usage: { seconds: 9 }, final: true }),
			]);
			expect(local.upgradeRequests).toHaveLength(1);
			expect(local.received.flat().some(message => message.type === "session.close")).toBe(false);
		} finally {
			await call.controller.stop();
			local.server.stop(true);
		}
	}, 2_000);

	test("normal controller stop still requests and records graceful final usage", async () => {
		const local = realtimeServer((type, send) => {
			if (type === "session.close") send({ type: "session.closed", usage: { seconds: 12 } });
		});
		const call = controllerAt(`http://127.0.0.1:${local.server.port}/v1`);
		try {
			await call.controller.start();
			await local.firstMessage;
			await call.controller.stop();
			expect(await call.ended).toBeUndefined();
			expect(call.terminals).toEqual([undefined]);
			expect(call.entries.filter(entry => entry.event === "usage")).toEqual([
				expect.objectContaining({ usage: { seconds: 12 }, final: true }),
			]);
			expect(local.received.flat().map(message => message.type)).toEqual(["session.update", "session.close"]);
		} finally {
			await call.controller.stop();
			local.server.stop(true);
		}
	}, 2_000);
});

describe("live transport without an endpoint", () => {
	test("still signals Codex with the openai-codex login", async () => {
		const providers: string[] = [];
		const authStorage = {
			oauth: {
				access: async (provider: string) => {
					providers.push(provider);
					return undefined;
				},
			},
		} as unknown as AuthStorage;
		const transport = new LiveTransport({
			authStorage,
			sessionId: "s1",
			instructions: "Be brief.",
			voice: "sol",
			sdpOffer: "v=0 offer",
			callbacks,
		});
		await expect(transport.connect()).rejects.toThrow("No Codex OAuth credential is available for a live call.");
		expect(providers).toEqual(["openai-codex"]);
	});
});

describe("live session offline mode", () => {
	function controllerFor(settings: Settings, modelProvider = "anthropic") {
		const endpoints: unknown[] = [];
		const providers: unknown[] = [];
		const usageEntries: object[] = [];
		// bun's spyOn types a class export's implementation as `never`; a plain constructible function suffices.
		const transportSpy = vi.spyOn(liveTransport, "LiveTransport") as unknown as {
			mockImplementation(implementation: (options: LiveTransportOptions) => object): void;
		};
		transportSpy.mockImplementation(function (options: LiveTransportOptions) {
			endpoints.push(options.endpoint);
			providers.push(options.provider);
			return {
				connect: async () => {},
				setMuted: async () => {},
				send: async () => {},
				close: async () => {},
				usage: { usage: { seconds: 23 }, final: false },
				sdpAnswer: "v=0 answer",
			};
		});
		const session = {
			modelRegistry: { authStorage: noCodexLogin },
			model: { provider: modelProvider },
			settings,
			sessionId: "s1",
			messages: [],
			sessionManager: {
				appendCustomEntry: (_type: string, data: { event?: string }) => {
					if (data.event === "usage") usageEntries.push(data);
					return "";
				},
			},
			subscribe: () => () => {},
			sendCustomMessage: async () => {},
		} as unknown as LiveSessionControllerOptions["session"];
		const controller = new LiveSessionController({
			session,
			extractAssistantText: () => "",
			sdpOffer: "v=0 offer",
			callbacks: { onPhase: () => {}, onLevels: () => {}, onTranscript: () => {}, onTerminal: () => {} },
		});
		return { controller, endpoints, providers, usageEntries };
	}

	test("allows an explicitly configured live endpoint", async () => {
		const settings = Settings.isolated({ "models.offline": true, "live.endpoint": "http://127.0.0.1:8080/v1" });
		const { controller, endpoints, usageEntries } = controllerFor(settings);
		await controller.start();
		expect(endpoints).toEqual([{ baseUrl: "http://127.0.0.1:8080/v1" }]);
		await controller.stop();
		expect(usageEntries).toEqual([
			{
				event: "usage",
				callId: expect.any(String),
				mediaIndex: 1,
				provider: "custom",
				usage: { seconds: 23 },
				final: false,
			},
		]);
	});

	test("still requires the live service's session provider without one", async () => {
		const { controller, endpoints } = controllerFor(Settings.isolated({ "models.offline": true }));
		await expect(controller.start()).rejects.toThrow("requires live.endpoint, or the session provider");
		expect(endpoints).toEqual([]);
	});

	test("runs auto on Stencil Cloud for a stencil session, without probing credentials", async () => {
		const { controller, providers, usageEntries } = controllerFor(
			Settings.isolated({ "models.offline": true }),
			"stencil",
		);
		await controller.start();
		expect(providers).toEqual(["stencil"]);
		await controller.stop();
		expect(usageEntries).toEqual([expect.objectContaining({ provider: "stencil", usage: { seconds: 23 } })]);
	});

	test("refuses a forced provider other than the session's", async () => {
		const { controller, endpoints } = controllerFor(
			Settings.isolated({ "models.offline": true, "live.provider": "codex" }),
			"stencil",
		);
		await expect(controller.start()).rejects.toThrow("stencil for Stencil Cloud");
		expect(endpoints).toEqual([]);
	});
});
