import { createRequire } from "node:module";
import type { WSClient } from "@wecom/aibot-node-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { wecomPlugin } from "./channel.js";
import { deleteWeComWebSocket, setWeComWebSocket } from "./state-manager.js";
import { loadOutboundMediaFromUrl } from "./openclaw-compat.js";
import { ABSOLUTE_MAX_BYTES } from "./const.js";
import * as agent from "./agent/api-client.js";

vi.mock("./openclaw-compat.js", async (original) => ({
  ...await original<typeof import("./openclaw-compat.js")>(),
  loadOutboundMediaFromUrl: vi.fn(),
}));
vi.mock("./agent/api-client.js", () => ({
  uploadMedia: vi.fn(), sendMedia: vi.fn(), sendText: vi.fn(),
}));

const pdf = Buffer.from("%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n");
const ctx = { cfg: {}, accountId: "test", to: "wecom:sample", text: "caption" };
const mediaUrl = "https://example.invalid/test.pdf?signature=private";
const media = { ...ctx, mediaUrl };
const secret = new Error("failed at /private/fixture.pdf " + mediaUrl);
const outbound = wecomPlugin.outbound!;
const send = outbound.sendMedia!;
const load = vi.mocked(loadOutboundMediaFromUrl);
const ws = {
  isConnected: true,
  uploadMedia: vi.fn(),
  sendMediaMessage: vi.fn(),
  sendMessage: vi.fn(),
};
const file = { channel: "wecom", chatId: "sample", messageId: "file-ack" };

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  load.mockResolvedValue({ buffer: pdf, contentType: "application/pdf" });
  ws.uploadMedia.mockResolvedValue({ media_id: "upload-id" });
  ws.sendMediaMessage.mockResolvedValue({ headers: { req_id: "file-ack" }, errcode: 0 });
  ws.sendMessage.mockResolvedValue({ headers: { req_id: "text-ack" }, errcode: 0 });
  setWeComWebSocket(ctx.accountId, ws as unknown as WSClient);
});

afterEach(() => {
  deleteWeComWebSocket(ctx.accountId);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("outbound.sendMedia", () => {
  it("无附件时与 sendText 一样只发送文字", async () => {
    for (const method of [send, outbound.sendText!]) {
      expect(await method(ctx)).toMatchObject({ messageId: "text-ack" });
    }
    expect(ws.sendMessage).toHaveBeenCalledTimes(2);
    expect(load).not.toHaveBeenCalled();
  });

  it("先上传，再发送文件和说明，只返回文件回执", async () => {
    expect(await send(media)).toEqual(file);
    expect(ws.uploadMedia).toHaveBeenCalledExactlyOnceWith(pdf, { type: "file", filename: "test.pdf" });
    expect(ws.sendMediaMessage).toHaveBeenCalledExactlyOnceWith("sample", "file", "upload-id");
    expect(ws.sendMessage).toHaveBeenCalledExactlyOnceWith("sample", {
      msgtype: "markdown", markdown: { content: "caption" },
    });
    expect(ws.uploadMedia).toHaveBeenCalledBefore(ws.sendMediaMessage);
    expect(ws.sendMediaMessage).toHaveBeenCalledBefore(ws.sendMessage);
  });

  it.each([
    ["load", 0, 0], ["size", 0, 0], ["loader size", 0, 0], ["upload", 1, 0],
    ["reject", 1, 1], ["timeout", 1, 1], ["missing ack", 1, 1],
  ] as const)("%s 时不发送文字兜底或暴露原始错误", async (step, uploads, sends) => {
    if (step === "load") load.mockRejectedValue(secret);
    if (step === "loader size") {
      const real = await vi.importActual<typeof import("./openclaw-compat.js")>("./openclaw-compat.js");
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(Buffer.alloc(ABSOLUTE_MAX_BYTES + 1))));
      load.mockImplementationOnce(real.loadOutboundMediaFromUrl);
    }
    if (step === "size") {
      load.mockResolvedValue({ buffer: Buffer.alloc(ABSOLUTE_MAX_BYTES + 1), contentType: "application/pdf" });
    }
    if (step === "upload") ws.uploadMedia.mockRejectedValue(secret);
    if (step === "reject") ws.sendMediaMessage.mockRejectedValue({ errcode: 93006, errmsg: secret.message });
    if (step === "timeout") ws.sendMediaMessage.mockRejectedValue(new Error("Reply ack timeout"));
    if (step === "missing ack") ws.sendMediaMessage.mockResolvedValue({});
    const error = await send(media).catch((err: Error) => err);
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).not.toMatch(/private|example.invalid/);
    if (step === "size" || step === "loader size") expect(String(error)).toContain("20MB");
    if (step === "reject") expect(String(error)).toContain("93006");
    if (step === "timeout") expect(String(error)).toMatch(/unconfirmed/i);
    expect(ws.uploadMedia).toHaveBeenCalledTimes(uploads);
    expect(ws.sendMediaMessage).toHaveBeenCalledTimes(sends);
    expect(ws.sendMessage).not.toHaveBeenCalled();
  });

  it("上传后宿主取消发送时不提交文件", async () => {
    const onPlatformSendDispatch = vi.fn().mockRejectedValue(new Error("cancelled"));
    const args = { ...media, onPlatformSendDispatch };
    await expect(send(args)).rejects.toThrow("cancelled");
    expect(ws.uploadMedia).toHaveBeenCalledBefore(onPlatformSendDispatch);
    expect(ws.sendMediaMessage).not.toHaveBeenCalled();
    expect(ws.sendMessage).not.toHaveBeenCalled();
  });

  it("文件 ACK 先于说明，说明失败保留文件回执", async () => {
    const onDeliveryResult = vi.fn();
    const args = { ...media, onDeliveryResult };
    ws.sendMessage.mockRejectedValue(secret);
    expect(await send(args)).toEqual({ ...file, meta: { captionFailed: true } });
    expect(onDeliveryResult).toHaveBeenCalledExactlyOnceWith(file);
    expect(ws.sendMediaMessage).toHaveBeenCalledBefore(onDeliveryResult);
    expect(onDeliveryResult).toHaveBeenCalledBefore(ws.sendMessage);
    expect(ws.sendMediaMessage).toHaveBeenCalledTimes(1);
    expect(ws.sendMessage).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toMatch(/private|example.invalid/);
  });

  it("降级提示失败也保留文件回执", async () => {
    load.mockResolvedValue({ buffer: Buffer.from("audio"), contentType: "audio/mpeg" });
    ws.sendMessage.mockRejectedValueOnce(secret);
    expect(await send({ ...media, text: "" })).toEqual({ ...file, meta: { downgradeNoteFailed: true } });
    expect(ws.sendMessage).toHaveBeenCalledTimes(1);
  });
});

describe("Agent HTTP", () => {
  const cfg = { channels: { wecom: { agent: {
    corpId: "test", corpSecret: "test", token: "test", encodingAESKey: "test",
  } } } };
  const args = { ...media, cfg };

  beforeEach(() => {
    deleteWeComWebSocket(ctx.accountId);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(pdf)));
    vi.mocked(agent.uploadMedia).mockResolvedValue("upload-id");
  });

  it.each(["download", "size", "upload", "send"])("%s 失败不降级为文字", async (step) => {
    if (step === "download") vi.mocked(fetch).mockResolvedValue(new Response(null, { status: 404 }));
    if (step === "size") vi.mocked(fetch).mockResolvedValue(new Response(Buffer.alloc(ABSOLUTE_MAX_BYTES + 1)));
    if (step === "upload") vi.mocked(agent.uploadMedia).mockRejectedValue(secret);
    if (step === "send") vi.mocked(agent.sendMedia).mockRejectedValue(secret);
    await expect(send(args)).rejects.toThrow(/^WeCom media/);
    expect(agent.uploadMedia).toHaveBeenCalledTimes(step === "download" || step === "size" ? 0 : 1);
    expect(agent.sendMedia).toHaveBeenCalledTimes(step === "send" ? 1 : 0);
    expect(agent.sendText).not.toHaveBeenCalled();
    expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain("private");
  });

  it("发送文件和说明成功时返回原有文件结果", async () => {
    expect(await send(args)).toEqual({ ...file, messageId: expect.stringMatching(/^agent-media-/) });
    expect(agent.sendMedia).toHaveBeenCalledTimes(1);
    expect(agent.sendText).toHaveBeenCalledTimes(1);
  });

  it("说明失败不重复发送文字，文件名不含查询参数", async () => {
    vi.mocked(agent.sendText).mockRejectedValueOnce(secret);
    expect(await send(args)).toMatchObject({ messageId: expect.stringMatching(/^agent-media-/), meta: { captionFailed: true } });
    expect(agent.uploadMedia).toHaveBeenCalledWith(expect.objectContaining({ filename: "test.pdf" }));
    expect(agent.sendMedia).toHaveBeenCalledTimes(1);
    expect(agent.sendText).toHaveBeenCalledTimes(1);
    expect(agent.sendMedia).toHaveBeenCalledBefore(vi.mocked(agent.sendText));
  });
});

// 锁定版走真实 deliverOutboundPayloads，新版使用公开的出站 bridge。
it("OpenClaw 不把文字 ID 计入 media 回执，保留文件和说明失败状态", async () => {
  const bridge = "openclaw/plugin-sdk/channel-outbound";
  const legacy = "openclaw/plugin-sdk/channel-test-helpers";
  let hasBridge = false;
  try {
    createRequire(import.meta.url).resolve(bridge);
    hasBridge = true;
  } catch {
    // OpenClaw 2026.5.6
  }
  if (hasBridge) {
    const { createChannelMessageAdapterFromOutbound } = await import(bridge);
    const adapter = createChannelMessageAdapterFromOutbound({ outbound });
    ws.uploadMedia.mockRejectedValueOnce(secret);
    await expect(adapter.send.media(media)).rejects.toMatchObject({
      code: "OPENCLAW_PLATFORM_MESSAGE_NOT_DISPATCHED", retryable: true,
    });
    ws.sendMediaMessage.mockRejectedValueOnce(secret);
    await expect(adapter.send.media(media)).rejects.toThrow("unconfirmed");
    ws.sendMessage.mockRejectedValueOnce(secret);
    const result = await adapter.send.media(media);
    expect(result.receipt.parts).toMatchObject([{ kind: "media", platformMessageId: "file-ack" }]);
    expect(result.meta).toEqual({ captionFailed: true });
    return;
  }

  const sdk = await import(legacy);
  const registry = sdk.createTestRegistry([{ pluginId: "wecom", plugin: wecomPlugin, source: "test" }]);
  sdk.setActivePluginRegistry(registry);
  try {
    const deliver = () => sdk.deliverOutboundPayloads({
      cfg: {}, channel: "wecom", to: ctx.to, accountId: ctx.accountId, skipQueue: true,
      payloads: [{ text: ctx.text, mediaUrl }],
    });
    ws.sendMediaMessage.mockRejectedValueOnce(secret);
    await expect(deliver()).rejects.toThrow();
    ws.sendMessage.mockRejectedValueOnce(secret);
    expect(await deliver()).toEqual([{ ...file, meta: { captionFailed: true } }]);
  } finally {
    sdk.setActivePluginRegistry(sdk.createTestRegistry());
  }
});
