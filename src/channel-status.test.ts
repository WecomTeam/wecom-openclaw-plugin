import { once } from "node:events";
import { expect, test, vi } from "vitest";
import { WebSocketServer } from "ws";
import { wecomPlugin } from "./channel.js";
import { monitorWeComProvider } from "./monitor.js";
import type { ResolvedWeComAccount } from "./utils.js";

const status = wecomPlugin.status!;

test("the WebSocket probe fails after disconnect and stays down until reauthentication", async () => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  const requests: Array<{ reply: () => void; close: () => void }> = [];
  server.on("connection", (socket) => {
    socket.on("message", (data) => {
      const frame = JSON.parse(data.toString());
      if (frame.cmd === "aibot_subscribe") {
        requests.push({
          reply: () => socket.send(JSON.stringify({ headers: frame.headers, errcode: 0 })),
          close: () => socket.terminate(),
        });
      }
    });
  });
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing test server port");
  const cfg = {};
  const account: ResolvedWeComAccount = {
    accountId: "probe-test",
    name: "Probe Test",
    enabled: true,
    websocketUrl: `ws://127.0.0.1:${address.port}`,
    botId: "synthetic-bot",
    secret: "synthetic-secret",
    sendThinkingMessage: false,
    config: {},
  };
  const probe = () => status.probeAccount!({ account, cfg, timeoutMs: 1000 });
  const abort = new AbortController();
  const log = vi.fn();
  const monitor = monitorWeComProvider({ account, config: cfg, runtime: { log }, abortSignal: abort.signal });
  try {
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    requests[0].reply();
    await vi.waitFor(() => expect(log).toHaveBeenCalledWith("[probe-test] Authentication successful"));
    expect(await probe()).toMatchObject({ ok: true });

    requests[0].close();
    await vi.waitFor(() => expect(log).toHaveBeenCalledWith(expect.stringContaining("[probe-test] WebSocket disconnected:")));
    expect(await probe()).toMatchObject({ ok: false });
    expect(await status.buildAccountSnapshot!({ account, cfg })).toMatchObject({ connected: false });

    await vi.waitFor(() => expect(requests).toHaveLength(2), { timeout: 4000 });
    expect(await probe()).toMatchObject({ ok: false });
    requests[1].reply();
    await vi.waitFor(async () => expect(await probe()).toMatchObject({ ok: true }));
    expect(await status.buildAccountSnapshot!({ account, cfg })).toMatchObject({ connected: true });
  } finally {
    abort.abort();
    for (const socket of server.clients) socket.terminate();
    await Promise.all([monitor, new Promise<void>((resolve) => server.close(() => resolve()))]);
  }
}, 8000);

test("a webhook-only account has no Bot WebSocket status", async () => {
  const account: ResolvedWeComAccount = {
    accountId: "webhook-test",
    name: "Webhook Test",
    enabled: true,
    websocketUrl: "",
    botId: "",
    secret: "",
    sendThinkingMessage: false,
    config: { connectionMode: "webhook" },
  };
  const cfg = {};
  expect(await status.probeAccount!({ account, cfg, timeoutMs: 1000 })).toEqual({ ok: true, status: 200 });
  expect(await status.buildAccountSnapshot!({ account, cfg })).not.toHaveProperty("connected");
});
