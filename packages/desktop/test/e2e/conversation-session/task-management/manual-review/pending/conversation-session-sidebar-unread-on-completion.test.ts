import { resolveE2EStorageRoot } from "#e2e/helpers/e2e-runtime-paths";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { TID_TASK_ITEM, TID_V4_TIMELINE, testId } from "@zcode/shared/test-ids";
import { clearAppData, clickTestIdByDom } from "#e2e/helpers/desktop-app";
import {
  getV4PaneSnapshot,
  prepareV4ConversationE2E,
  selectV4TaskById,
  sendV4Prompt,
  sendV4PromptAndWaitAccepted,
  startNewV4Draft,
  waitForV4AssistantMessageContaining,
  waitForV4ConversationState,
  waitForV4Pane,
  waitForV4TimelineContaining,
} from "#e2e/helpers/v4-conversation";
import { ensureUpstreamProviderForE2E } from "#e2e/helpers/upstream-provider";

const CASE_TIMEOUT_MS = 240_000;
const SEED_MARKER = "E2E_TSL46_SEED";
const SEED_REPLY = "TSL46_SEED_OK";
const OPEN_ROUND_MARKER = "E2E_TSL46_ROUND_OPEN";
const OPEN_ROUND_REPLY = "TSL46_ROUND_OPEN_OK";
const CONTENT_ROUND_MARKER = "E2E_TSL46_ROUND_CONTENT";
const CONTENT_ROUND_REPLY = "TSL46_ROUND_CONTENT_OK";
const ROW_ROUND_MARKER = "E2E_TSL46_ROUND_ROW";
const ROW_ROUND_REPLY = "TSL46_ROUND_ROW_OK";

/**
 * 未读新口径：终态完成即未读（不论用户是否看着），浏览器确认 click/tap 后即已读。
 * 该候选验证 seed 完成未读 → 真实内容点击清除 → 再次完成新 marker → 切走保持 →
 * 内容子元素点击清除 → 触摸滚动/拖滚动条保持 → 任务行点击清除的完整闭环。
 */
describe("TSL46：任务完成即未读，点击会话内容区或任务行清除", () => {
  after(async () => {
    await browser.electron.restoreAllMocks();
    await clearAppData();
  });

  it("正打开任务完成后亮蓝点，切走保持；点内容区与点任务行分别按 CAS 清除", async function () {
    this.timeout(CASE_TIMEOUT_MS);

    await prepareV4ConversationE2E();
    // pending case 独立跑时 app data 每次重建；显式选择 replay provider，避免草稿停在
    // 未鉴权 builtin provider 让发送按钮一直禁用。
    await ensureUpstreamProviderForE2E();
    await sendV4Prompt(`${SEED_MARKER}: Reply with exactly "${SEED_REPLY}".`);
    await waitForV4TimelineContaining(SEED_REPLY, 45_000);
    await waitForV4Pane(
      (snapshot) => Boolean(snapshot.sessionId && snapshot.sessionId !== "draft"),
      "未读完成 case 没有建立正式 session",
      45_000,
    );
    const taskId = (await getV4PaneSnapshot()).sessionId;
    if (!taskId || taskId === "draft") {
      throw new Error(`未读完成 case 缺少 taskId: ${String(taskId)}`);
    }

    await waitForTaskRow(taskId);
    // seed 轮本身已经完成：先等 Host 写入与界面蓝点一致，再用真实内容点击清除。
    // 旧用例先等“初始 marker 为 null”，会抢在 seed 未读写入前通过或直接超时，不能证明任何状态。
    const seedUnreadAt = await waitForTaskIndexUnreadValue(
      taskId,
      "seed 完成后没有写入 tasks-index unread_at",
    );
    await waitForTaskUnreadIndicator(taskId, true, "seed 完成后没有显示蓝点");

    // a. 真实内容点击（内容子元素 click，不是滚动容器 pointerdown）清除 seed 未读。
    expect(await clickTimelineContent()).toBe(true);
    await waitForTaskUnreadIndicator(taskId, false, "内容点击后 seed 蓝点没有消失");
    await waitForTaskIndexUnread(taskId, null, "内容点击后 seed tasks-index 仍是未读");

    // b. 当前正打开该任务时再跑一轮，等终态完成：完成即未读，且 marker 严格大于 seed。
    await sendV4PromptAndWaitAccepted(
      `${OPEN_ROUND_MARKER}: Reply with exactly "${OPEN_ROUND_REPLY}".`,
      OPEN_ROUND_MARKER,
      "正打开任务的第二轮 prompt 没有被接受",
    );
    await waitForTerminalCompletion(OPEN_ROUND_REPLY, "正打开任务的第二轮没有到达终态");
    const openUnreadAt = await waitForTaskIndexUnreadValue(
      taskId,
      "正打开任务完成后没有写入 tasks-index unread_at",
    );
    expect(openUnreadAt).toBeGreaterThan(seedUnreadAt);
    await waitForTaskUnreadIndicator(taskId, true, "正打开任务完成后没有显示蓝点");

    // c. 切到另一个任务（新草稿）后，原任务必须保持未读，且 marker 不被后台刷新改写。
    await startNewV4Draft();
    await waitForTaskUnreadIndicator(taskId, true, "切到草稿后原任务的蓝点被自动清除");
    await waitForTaskIndexUnreadEquals(
      taskId,
      openUnreadAt,
      "切到草稿后 tasks-index 未读 marker 被自动清除",
    );

    // d. 「窗口被动回到前台但不点击」在 WebDriver 里没有可靠的 alt-tab/任务栏恢复等价事件，
    // 本候选不伪造 blur/focus 断言；该子场景保留给人工复核，产品侧也已取消聚焦自动清除。
    // （未覆盖：被动回到前台后保持未读。）

    // e. 回到原任务再跑一轮制造新的未读。回到原任务本身是任务行已读入口，
    // 这里不在该点击上做断言，只把它作为进入会话内容区点击的前置导航。
    await selectV4TaskById(taskId);
    await sendV4PromptAndWaitAccepted(
      `${CONTENT_ROUND_MARKER}: Reply with exactly "${CONTENT_ROUND_REPLY}".`,
      CONTENT_ROUND_MARKER,
      "会话内容区清除前的 prompt 没有被接受",
    );
    await waitForTerminalCompletion(CONTENT_ROUND_REPLY, "会话内容区清除前的轮次没有到达终态");
    const contentUnreadAt = await waitForTaskIndexUnreadValue(
      taskId,
      "新轮次完成后没有写入 tasks-index unread_at",
    );
    expect(contentUnreadAt).toBeGreaterThan(openUnreadAt);
    await waitForTaskUnreadIndicator(taskId, true, "新轮次完成后没有重新显示蓝点");

    // f. 真实内容子元素点击 → 已读；滚动容器自身（滚动条）不参与。
    expect(await clickTimelineContent()).toBe(true);
    await waitForTaskUnreadIndicator(taskId, false, "点击会话内容子元素后蓝点没有消失");
    await waitForTaskIndexUnread(taskId, null, "点击会话内容子元素后 tasks-index 仍是未读");

    // g. 再跑一轮完成 → 重新未读；触摸滚动和拖原生滚动条均不得清除，点任务行才清除。
    await sendV4PromptAndWaitAccepted(
      `${ROW_ROUND_MARKER}: Reply with exactly "${ROW_ROUND_REPLY}".`,
      ROW_ROUND_MARKER,
      "任务行清除前的 prompt 没有被接受",
    );
    await waitForTerminalCompletion(ROW_ROUND_REPLY, "任务行清除前的轮次没有到达终态");
    const rowUnreadAt = await waitForTaskIndexUnreadValue(
      taskId,
      "再次完成后没有写入 tasks-index unread_at",
    );
    expect(rowUnreadAt).toBeGreaterThan(contentUnreadAt);
    await waitForTaskUnreadIndicator(taskId, true, "再次完成后没有重新显示蓝点");

    expect(await dispatchTimelineTouchScroll()).toBe(true);
    await assertTaskStaysUnread(taskId, rowUnreadAt, "触摸滚动后蓝点或 tasks-index marker 被清除");
    expect(await dispatchTimelineScrollbarGesture()).toBe(true);
    await assertTaskStaysUnread(taskId, rowUnreadAt, "拖原生滚动条后蓝点或 tasks-index marker 被清除");

    await clickTestIdByDom(testId(TID_TASK_ITEM, taskId), {
      timeout: 15_000,
      timeoutMsg: "再次未读后的 task 行不可点击",
    });
    await waitForTaskUnreadIndicator(taskId, false, "点击任务行后蓝点没有消失");
    await waitForTaskIndexUnread(taskId, null, "点击任务行后 tasks-index 仍是未读");
  });
});

async function waitForTerminalCompletion(replyMarker: string, timeoutMsg: string) {
  // 先确认 assistant 回复已渲染，再等 renderer 离开 streaming：未读写入只由终态事件产生。
  await waitForV4AssistantMessageContaining(replyMarker, 60_000);
  await waitForV4ConversationState(
    (state) => state.state !== "streaming",
    timeoutMsg,
    60_000,
  );
}

/** 向 ConversationTimeline 的内容子元素派发真实 DOM click（target 不是滚动容器自身）。 */
async function clickTimelineContent(): Promise<boolean> {
  return browser.execute((timelineTestId) => {
    const timeline = document.querySelector<HTMLElement>(`[data-testid="${timelineTestId}"]`);
    const target = timeline?.querySelector<HTMLElement>("[data-row-id]");
    if (!target) {
      return false;
    }
    target.click();
    return true;
  }, TID_V4_TIMELINE);
}

/** 触摸从内容子元素起手滚动：pointerdown/move/up 后再补发 click，确认容差判定阻止清读。 */
async function dispatchTimelineTouchScroll(): Promise<boolean> {
  return browser.execute((timelineTestId) => {
    const timeline = document.querySelector<HTMLElement>(`[data-testid="${timelineTestId}"]`);
    const target = timeline?.querySelector<HTMLElement>("[data-row-id]");
    if (!target) {
      return false;
    }
    const rect = target.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const startY = rect.top + rect.height / 2;
    const endY = startY - 80;
    const dispatch = (type: string, y: number, buttons: number) =>
      target.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          cancelable: true,
          composed: true,
          pointerId: 7,
          pointerType: "touch",
          isPrimary: true,
          button: 0,
          buttons,
          clientX: x,
          clientY: y,
        }),
      );
    dispatch("pointerdown", startY, 1);
    dispatch("pointermove", endY, 1);
    dispatch("pointerup", endY, 0);
    // 部分平台在 touchend 后仍可能补发 click；已移动超过容差时不得当作查看。
    target.click();
    return true;
  }, TID_V4_TIMELINE);
}

/** 命中滚动容器自身（原生滚动条/预留槽）的 pointer 手势，click 也不得清未读。 */
async function dispatchTimelineScrollbarGesture(): Promise<boolean> {
  return browser.execute((timelineTestId) => {
    const timeline = document.querySelector<HTMLElement>(`[data-testid="${timelineTestId}"]`);
    if (!timeline) {
      return false;
    }
    const rect = timeline.getBoundingClientRect();
    const x = rect.right - 2;
    const y = rect.top + rect.height / 2;
    const dispatch = (type: string, buttons: number) =>
      timeline.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          cancelable: true,
          composed: true,
          pointerId: 8,
          pointerType: "mouse",
          isPrimary: true,
          button: 0,
          buttons,
          clientX: x,
          clientY: y,
        }),
      );
    dispatch("pointerdown", 1);
    dispatch("pointermove", 1);
    dispatch("pointerup", 0);
    timeline.click();
    return true;
  }, TID_V4_TIMELINE);
}

async function assertTaskStaysUnread(taskId: string, expectedMarker: number, message: string) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await browser.pause(400);
    const marker = readTaskIndexUnread(taskId);
    const indicator = await isTaskUnreadIndicatorVisible(taskId);
    if (marker !== expectedMarker || !indicator) {
      throw new Error(`${message}: marker=${String(marker)} indicator=${String(indicator)}`);
    }
  }
}

async function isTaskUnreadIndicatorVisible(taskId: string): Promise<boolean> {
  return browser.execute(
    (taskItemTestId) =>
      Boolean(
        document
          .querySelector<HTMLElement>(`[data-testid="${taskItemTestId}"]`)
          ?.querySelector('[data-unread-indicator="true"]'),
      ),
    testId(TID_TASK_ITEM, taskId),
  );
}

async function waitForTaskRow(taskId: string) {
  await browser.waitUntil(
    () =>
      browser.execute(
        (taskItemTestId) => Boolean(document.querySelector(`[data-testid="${taskItemTestId}"]`)),
        testId(TID_TASK_ITEM, taskId),
      ),
    {
      timeout: 30_000,
      timeoutMsg: `侧栏没有出现 task 行: ${taskId}`,
    },
  );
}

async function waitForTaskUnreadIndicator(taskId: string, expected: boolean, timeoutMsg: string) {
  await browser.waitUntil(
    () =>
      browser
        .execute(
          (taskItemTestId) =>
            Boolean(
              document
                .querySelector<HTMLElement>(`[data-testid="${taskItemTestId}"]`)
                ?.querySelector('[data-unread-indicator="true"]'),
            ),
          testId(TID_TASK_ITEM, taskId),
        )
        .then((visible) => visible === expected),
    { timeout: 15_000, timeoutMsg },
  );
}

async function waitForTaskIndexUnreadValue(taskId: string, timeoutMsg: string): Promise<number> {
  let marker: number | undefined;
  await browser.waitUntil(
    () => {
      const unreadAt = readTaskIndexUnread(taskId);
      if (typeof unreadAt !== "number") return false;
      marker = unreadAt;
      return true;
    },
    { timeout: 15_000, timeoutMsg },
  );
  return marker as number;
}

async function waitForTaskIndexUnreadEquals(taskId: string, expected: number, timeoutMsg: string) {
  await browser.waitUntil(() => readTaskIndexUnread(taskId) === expected, {
    timeout: 15_000,
    timeoutMsg,
  });
}

async function waitForTaskIndexUnread(
  taskId: string,
  expected: "number" | null,
  timeoutMsg: string,
) {
  await browser.waitUntil(
    () => {
      const unreadAt = readTaskIndexUnread(taskId);
      return expected === "number" ? typeof unreadAt === "number" : unreadAt === null;
    },
    { timeout: 15_000, timeoutMsg },
  );
}

function readTaskIndexUnread(taskId: string): number | null | undefined {
  const db = new DatabaseSync(join(resolveE2EStorageRoot(), "v2", "tasks-index.sqlite"));
  try {
    const row = db.prepare("select unread_at from tasks where task_id = ?").get(taskId) as
      | { unread_at?: number | null }
      | undefined;
    return row?.unread_at;
  } finally {
    db.close();
  }
}
