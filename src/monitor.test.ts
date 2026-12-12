import { beforeEach, expect, test, vi } from "vitest";
import { generateReqId } from "@wecom/aibot-node-sdk";
import { enqueueWeComChatTask } from "./chat-queue.js";
import { monitorWeComProvider } from "./monitor.js";
import { getDefaultMediaLocalRoots } from "./openclaw-compat.js";
import { resolveWeComAccount } from "./utils.js";

const { ws, dispatch } = vi.hoisted(() => ({
  ws: {
    isConnected: true,
    on: vi.fn(),
    connect: vi.fn(),
    disconnect: vi.fn(),
    replyStream: vi.fn().mockResolvedValue({}),
    sendMessage: vi.fn().mockResolvedValue({}),
    uploadMedia: vi.fn().mockResolvedValue({ media_id: "media" }),
    sendMediaMessage: vi.fn().mockResolvedValue({}),
  },
  dispatch: vi.fn(),
}));

vi.mock("@wecom/aibot-node-sdk", () => ({
  WSClient: class {
    constructor() { return ws; }
  },
  generateReqId: vi.fn(),
}));
vi.mock("./state-manager.js", () => ({
  warmupReqIdStore: async () => 0,
  startMessageStateCleanup: vi.fn(),
  stopMessageStateCleanup: vi.fn(),
  setReqIdForChat: vi.fn(),
  setMessageState: vi.fn(),
  deleteMessageState: vi.fn(),
  cleanupAccount: vi.fn(),
}));
vi.mock("./chat-queue.js", { spy: true });
vi.mock("./openclaw-compat.js", () => ({
  DEFAULT_ACCOUNT_ID: "test",
  resolveStateDir: () => "/synthetic",
  getDefaultMediaLocalRoots: vi.fn().mockResolvedValue([]),
  loadOutboundMediaFromUrl: async () => ({
    buffer: Buffer.from("synthetic"),
    contentType: "application/pdf",
  }),
}));
vi.mock("./runtime.js", () => ({
  getWeComRuntime: () => ({
    channel: {
      routing: { resolveAgentRoute: () => ({ agentId: "test", sessionKey: "test" }) },
      session: { resolveStorePath: () => "", recordInboundSession: vi.fn() },
      reply: {
        finalizeInboundContext: (ctx: unknown) => ctx,
        dispatchReplyWithBufferedBlockDispatcher: dispatch,
      },
    },
  }),
}));

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(generateReqId).mockReturnValueOnce("stream").mockReturnValue("other");
});

async function reply(payload?: { text?: string; mediaUrls?: readonly string[] }) {
  dispatch.mockImplementationOnce(async ({ dispatcherOptions }) => {
    await dispatcherOptions.onReplyStart();
    if (payload) await dispatcherOptions.deliver(payload, { kind: "final" });
  });
  const controller = new AbortController();
  const running = monitorWeComProvider({
    account: resolveWeComAccount({}),
    config: {},
    runtime: { log: vi.fn(), error: vi.fn(), exit: vi.fn() },
    abortSignal: controller.signal,
  });
  try {
    const [, receive] = ws.on.mock.calls.find(([event]) => event === "message")!;
    await receive({
      headers: { req_id: "req" },
      body: { msgid: "msg", from: { userid: "user" }, msgtype: "text", text: { content: "test" } },
    });
    // The message handler returns as soon as the task has been enqueued.
    await vi.mocked(enqueueWeComChatTask).mock.results[0].value.promise;
  } finally {
    controller.abort();
    await running;
  }
}

const local = "/synthetic/private.pdf";
const remote = "https://example.invalid/file.pdf?token=secret";

test("all attachments fail: close the thinking stream with safe failure details", async () => {
  ws.uploadMedia.mockRejectedValueOnce(new Error(`LocalMediaAccessError: ${local}`));
  ws.sendMediaMessage.mockRejectedValueOnce(new Error(`raw error: ${remote}`));
  await reply({ mediaUrls: [local, remote] });
  expect(ws.uploadMedia).toHaveBeenCalledTimes(2);
  expect(ws.sendMediaMessage).toHaveBeenCalledTimes(1);
  expect(ws.replyStream).toHaveBeenCalledTimes(2);
  expect(ws.replyStream).toHaveBeenLastCalledWith(
    expect.anything(), "stream", expect.stringContaining("文件发送失败"), true,
  );
  const text = ws.replyStream.mock.calls[1][2];
  expect(text).toContain("权限");
  expect(text.match(/文件发送失败/g)).toHaveLength(2);
  expect(text).not.toMatch(/synthetic|private\.pdf|example\.invalid|secret|raw error|LocalMediaAccessError/);
  expect(ws.sendMessage).not.toHaveBeenCalled();
});

test.each(["thinking", "finish"])("stream expires at %s: send failure once via markdown", async (stage) => {
  if (stage === "finish") ws.replyStream.mockResolvedValueOnce({});
  ws.replyStream.mockRejectedValueOnce({ errcode: 846608 });
  ws.sendMediaMessage.mockRejectedValueOnce(new Error(`raw error: ${remote}`));
  await reply({ mediaUrls: [remote] });
  expect(ws.uploadMedia).toHaveBeenCalledTimes(1);
  expect(ws.sendMediaMessage).toHaveBeenCalledTimes(1);
  expect(ws.replyStream).toHaveBeenCalledTimes(stage === "finish" ? 2 : 1);
  expect(ws.sendMessage).toHaveBeenCalledExactlyOnceWith("user", {
    msgtype: "markdown",
    markdown: { content: expect.stringContaining("文件发送失败") },
  });
  expect(ws.sendMessage.mock.calls[0][1].markdown.content).not.toMatch(/example\.invalid|secret|raw error/);
});

test("mixed delivery falls back once without re-uploading when the final frame expires", async () => {
  ws.replyStream.mockResolvedValueOnce({}).mockRejectedValueOnce({ errcode: 846608 });
  ws.sendMediaMessage.mockRejectedValueOnce(new Error(`failed: ${remote}`));
  await reply({ mediaUrls: [remote, local] });
  expect(ws.uploadMedia).toHaveBeenCalledTimes(2);
  expect(ws.sendMediaMessage).toHaveBeenCalledTimes(2);
  expect(ws.sendMessage).toHaveBeenCalledExactlyOnceWith("user", {
    msgtype: "markdown",
    markdown: { content: expect.stringContaining("文件发送失败") },
  });
  expect(ws.sendMessage.mock.calls[0][1].markdown.content).not.toContain(remote);
});

test("a batch setup error does not expose the exception", async () => {
  vi.mocked(getDefaultMediaLocalRoots).mockRejectedValueOnce(new Error(`raw error: ${local}`));
  await reply({ mediaUrls: [local] });
  expect(ws.replyStream.mock.calls.at(-1)?.[2]).toContain("文件发送失败");
  expect(ws.replyStream.mock.calls.at(-1)?.[2]).not.toMatch(/raw error|synthetic/);
});

test("partial success keeps the failure summary", async () => {
  ws.sendMediaMessage.mockRejectedValueOnce(new Error("failed"));
  await reply({ mediaUrls: [remote, local] });
  expect(ws.uploadMedia).toHaveBeenCalledTimes(2);
  expect(ws.sendMediaMessage).toHaveBeenCalledTimes(2);
  expect(ws.replyStream.mock.calls.at(-1)?.[2]).toContain("文件发送失败");
  expect(ws.replyStream.mock.calls.at(-1)?.[2]).not.toContain(remote);
});

const card = '```json\n{"card_type":"text_notice"}\n```';

test.each([
  ["正文", "正文"],
  [card, "📋 卡片消息已发送。"],
])("prioritizes %s over a media failure", async (text, expected) => {
  ws.sendMediaMessage.mockRejectedValueOnce(new Error("failed"));
  await reply({ text, mediaUrls: [local] });
  expect(ws.sendMediaMessage).toHaveBeenCalledTimes(1);
  expect(ws.replyStream).toHaveBeenLastCalledWith(expect.anything(), "stream", expected, true);
});

test.each([
  [{ mediaUrls: [local, remote] }, "📎 文件已发送，请查收。"],
  [{ text: "正文" }, "正文"],
  [{ text: card }, "📋 卡片消息已发送。"],
  [undefined, "✅ 已收到"],
] as const)("preserves %s", async (payload, expected) => {
  await reply(payload);
  expect(ws.replyStream).toHaveBeenLastCalledWith(expect.anything(), "stream", expected, true);
});
