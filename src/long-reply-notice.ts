const DEFAULT_NOTICE_TEXT = "任务仍在处理中，完成后会在当前会话发送结果，无需重复提交。";
const MAX_TIMER_DELAY_MS = 2_147_483_647;

export function createLongReplyNotice(
  afterMs: number | undefined,
  text: string | undefined,
  send: (text: string) => Promise<void>,
) {
  const delay = afterMs ?? 0;
  if (!Number.isInteger(delay) || delay <= 0 || delay > MAX_TIMER_DELAY_MS) {
    return undefined;
  }

  const message = typeof text === "string" && text.trim() ? text.trim() : DEFAULT_NOTICE_TEXT;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let sending: Promise<void> | undefined;

  return {
    start() {
      if (timer !== undefined) return;
      timer = setTimeout(() => {
        sending = send(message);
      }, delay);
    },
    waitForSend() {
      return sending;
    },
    stop() {
      clearTimeout(timer);
      return sending;
    },
  };
}
