import assert from "node:assert/strict";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createLongReplyNotice } from "./long-reply-notice.js";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it.each([undefined, 0, -1, 1.5, Infinity, 2_147_483_648])(
  "leaves the notice disabled for delay %s",
  (afterMs) => {
    expect(createLongReplyNotice(afterMs, undefined, vi.fn())).toBeUndefined();
  },
);

it("sends the configured notice once, measured from dispatch", async () => {
  const send = vi.fn().mockResolvedValue(undefined);
  const notice = createLongReplyNotice(100, "Still working.", send);
  assert.ok(notice);

  await vi.advanceTimersByTimeAsync(200);
  expect(send).not.toHaveBeenCalled();
  notice.start();
  await vi.advanceTimersByTimeAsync(90);
  notice.start();
  expect(send).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(10);
  expect(send).toHaveBeenCalledExactlyOnceWith("Still working.");
  notice.start();
  await vi.advanceTimersByTimeAsync(200);
  expect(send).toHaveBeenCalledTimes(1);
});

it("shows the built-in text when only a delay is configured", async () => {
  const send = vi.fn().mockResolvedValue(undefined);
  const notice = createLongReplyNotice(240_000, undefined, send);
  assert.ok(notice);
  notice.start();
  await vi.advanceTimersByTimeAsync(239_999);
  expect(send).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(send).toHaveBeenCalledExactlyOnceWith(
    "任务仍在处理中，完成后会在当前会话发送结果，无需重复提交。",
  );
});

it("cancels the notice if the reply finishes first", async () => {
  const send = vi.fn().mockResolvedValue(undefined);
  const notice = createLongReplyNotice(100, undefined, send);
  assert.ok(notice);

  notice.start();
  await vi.advanceTimersByTimeAsync(99);
  await notice.stop();
  await vi.advanceTimersByTimeAsync(100);
  expect(send).not.toHaveBeenCalled();
});

it("waits for the in-flight notice before writing the final reply", async () => {
  let acknowledge = () => {};
  const send = vi.fn(() => new Promise<void>((resolve) => {
    acknowledge = resolve;
  }));
  const notice = createLongReplyNotice(100, " ", send);
  assert.ok(notice);

  notice.start();
  await vi.advanceTimersByTimeAsync(100);
  expect(send).toHaveBeenCalledExactlyOnceWith("任务仍在处理中，完成后会在当前会话发送结果，无需重复提交。");
  const final = vi.fn();
  const pending = notice.waitForSend();
  assert.ok(pending);
  const completion = pending.then(final);
  expect(notice.stop()).toBe(pending);
  expect(final).not.toHaveBeenCalled();

  acknowledge();
  await completion;
  expect(final).toHaveBeenCalledTimes(1);
});
