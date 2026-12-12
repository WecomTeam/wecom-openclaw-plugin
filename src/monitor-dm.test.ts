import { EventEmitter } from "node:events";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { monitorWeComProvider } from "./monitor.js";
import { resolveWeComAccount } from "./utils.js";

const socket = new EventEmitter();
const reply = vi.fn(async (_frame: unknown, _stream: string, _text: string, _finish: boolean) => {});
const proactive = vi.fn(async (_chat: string, _body: unknown) => {});
const dispatch = vi.fn<(args: {
  ctx: { Body: string; SenderId: string; MediaPaths?: string[] };
  replyOptions: { abortSignal: AbortSignal };
  dispatcherOptions: { deliver: (payload: { text: string }, info: { kind: "final" }) => Promise<void> };
}) => Promise<void>>();

vi.mock("@wecom/aibot-node-sdk", () => ({
  generateReqId: () => "stream",
  WSClient: class {
    isConnected = true;
    replyStream = reply;
    sendMessage = proactive;
    on = socket.on.bind(socket);
    connect() {}
    disconnect() { socket.removeAllListeners(); }
  },
}));

vi.mock("./runtime.js", () => ({
  getWeComRuntime: () => ({
    channel: {
      commands: { isControlCommandMessage: (text: string) => text === "reset" },
      routing: { resolveAgentRoute: () => ({ matchedBy: "binding.account" }) },
      session: { resolveStorePath: () => "store", recordInboundSession: async () => {} },
      reply: {
        finalizeInboundContext: (ctx: unknown) => ctx,
        dispatchReplyWithBufferedBlockDispatcher: dispatch,
      },
    },
  }),
}));

vi.mock("./media-handler.js", () => ({
  downloadAndSaveImages: async () => [],
  downloadAndSaveFiles: async ({ fileUrls }: { fileUrls: string[] }) =>
    fileUrls.filter((url) => url.endsWith("/report")).map(() => ({ path: "report.txt" })),
}));

let controller: AbortController;
let monitor: Promise<void>;
let sequence = 0;
function start(dmBatchWindowMs?: number, longReplyNoticeAfterMs?: number) {
  controller = new AbortController();
  const account = resolveWeComAccount({});
  if (dmBatchWindowMs !== undefined) account.config.dmBatchWindowMs = dmBatchWindowMs;
  if (longReplyNoticeAfterMs !== undefined) account.config.longReplyNoticeAfterMs = longReplyNoticeAfterMs;
  monitor = monitorWeComProvider({
    account, config: {}, abortSignal: controller.signal,
    runtime: { log: vi.fn(), error: vi.fn(), exit: () => { throw Error("unexpected exit"); } },
  });
}

function send(input: string | { file: string }, userid = "alice") {
  const msgid = String(++sequence);
  const payload = typeof input === "string"
    ? { msgtype: "text", text: { content: input } }
    : { msgtype: "file", file: { url: "https://example.invalid/" + input.file } };
  socket.emit("message", {
    headers: { req_id: msgid }, body: { msgid, chattype: "single", from: { userid }, ...payload },
  });
}

beforeEach(() => vi.useFakeTimers());
afterEach(async () => {
  controller.abort();
  await monitor;
  vi.clearAllMocks();
  vi.useRealTimers();
});

it.each([true, false])("dispatches a complete pair immediately, file first = %s", async (fileFirst) => {
  start(10_000);
  const file = { file: "report" };
  send(fileFirst ? file : "review");
  await vi.advanceTimersByTimeAsync(4_000);
  expect(dispatch).not.toHaveBeenCalled();
  send(fileFirst ? "review" : file);
  await vi.advanceTimersByTimeAsync(0);
  expect(dispatch.mock.calls[0][0].ctx).toMatchObject({ Body: "review", MediaPaths: ["report.txt"] });
  await vi.advanceTimersByTimeAsync(10_000);
  expect(dispatch).toHaveBeenCalledTimes(1);
  expect(reply).toHaveBeenCalledTimes(1);
});

it("starts the window at the first message and keeps senders separate", async () => {
  start(10_000);
  send("one");
  await vi.advanceTimersByTimeAsync(4_000);
  send("two");
  send({ file: "report" }, "bob");
  await vi.advanceTimersByTimeAsync(5_999);
  expect(dispatch).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(dispatch.mock.calls[0][0].ctx).toMatchObject({ Body: "one\ntwo", MediaPaths: undefined });
  await vi.advanceTimersByTimeAsync(4_000);
  expect(dispatch.mock.calls[1][0].ctx).toMatchObject({ SenderId: "bob", MediaPaths: ["report.txt"] });
});

it("does not batch by default", async () => {
  start();
  send("one");
  send("two");
  await vi.advanceTimersByTimeAsync(0);
  expect(dispatch.mock.calls.map(([{ ctx }]) => ctx.Body)).toEqual(["one", "two"]);
});

it("cancels a pending batch but passes idle /stop and control commands to OpenClaw", async () => {
  start(10_000);
  send("pending");
  send("/stop");
  await vi.advanceTimersByTimeAsync(0);
  expect(dispatch).not.toHaveBeenCalled();
  expect(reply).toHaveBeenCalledTimes(1);
  send("/stop");
  send("reset");
  await vi.advanceTimersByTimeAsync(0);
  expect(dispatch.mock.calls.map(([{ ctx }]) => ctx.Body)).toEqual(["/stop", "reset"]);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(dispatch).toHaveBeenCalledTimes(2);
});

it("aborts only the sender's active turn and ignores late output", async () => {
  start();
  dispatch.mockImplementationOnce(async ({ replyOptions, dispatcherOptions }) => {
    await new Promise<void>((resolve) => replyOptions.abortSignal.addEventListener("abort", () => resolve()));
    await dispatcherOptions.deliver({ text: "late" }, { kind: "final" });
  });
  send("work");
  await vi.advanceTimersByTimeAsync(0);
  const signal = dispatch.mock.calls[0][0].replyOptions.abortSignal;
  send("/stop", "bob");
  await vi.advanceTimersByTimeAsync(0);
  expect(signal.aborted).toBe(false);
  reply.mockClear();
  send("/stop");
  await vi.advanceTimersByTimeAsync(0);
  expect(signal.aborted).toBe(true);
  expect(reply.mock.calls.map((call) => call[2])).toEqual(["已请求停止当前回复。"]);
});

it("reports a missing attachment without dispatching just the instructions", async () => {
  start(10_000);
  send("review");
  send({ file: "missing" });
  await vi.advanceTimersByTimeAsync(0);
  expect(dispatch).not.toHaveBeenCalled();
  expect(reply.mock.calls[0][2]).toContain("附件下载失败");
});

it.each([false, true])("only posts the final result if the turn completed after the notice, stopped = %s", async (stop) => {
  start(0, 1000);
  dispatch.mockImplementationOnce(async ({ dispatcherOptions }) => {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await dispatcherOptions.deliver({ text: "result" }, { kind: "final" });
  });
  send("work");
  await vi.advanceTimersByTimeAsync(1000);
  expect(reply).toHaveBeenCalledTimes(1);
  expect(reply.mock.calls[0][3]).toBe(true);
  expect(proactive).not.toHaveBeenCalled();
  if (stop) send("/stop");
  await vi.advanceTimersByTimeAsync(500);
  expect(reply).toHaveBeenCalledTimes(stop ? 2 : 1);
  if (stop) {
    expect(proactive).not.toHaveBeenCalled();
  } else {
    expect(proactive).toHaveBeenCalledExactlyOnceWith("alice", {
      msgtype: "markdown", markdown: { content: "result" },
    });
  }
});
