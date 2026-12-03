// TSL44：会话任务行右键菜单关闭后不残留悬停操作条；真实键盘焦点仍显示操作条，归档二次确认在鼠标移出后保留。
// 覆盖验收 ZC4-ROW-01：「右键 × 悬停」交叉、:focus-visible 键盘焦点、归档确认移出保留，以及普通悬停回归。
import { TID_TASK_ARCHIVE, TID_TASK_ITEM, TID_V4_SESSION_PANE, testId } from "@zcode/shared/test-ids";
import { clearAppData } from "#e2e/helpers/desktop-app";
import {
  V4_MAIN_PANE_ID,
  getV4PaneSnapshot,
  prepareV4ConversationE2E,
  sendV4Prompt,
  waitForV4Pane,
  waitForV4TimelineContaining,
} from "#e2e/helpers/v4-conversation";

const PROJECT_SEED_MARKER = "E2E_TSL44_PROJECT_ROW_MENU_SEED";
const PROJECT_REPLY_TOKEN = "TSL44_PROJECT_ROW_MENU_OK";
const GROUPED_SEED_MARKER = "E2E_TSL44_GROUPED_ROW_MENU_SEED";
const GROUPED_REPLY_TOKEN = "TSL44_GROUPED_ROW_MENU_OK";

const CASE_TIMEOUT_MS = 180_000;
const GROUPED_VIEW_SELECTOR = '[data-testid="task-grouped-view"]';
const CONTEXT_MENU_ITEM_SELECTOR = '[role="menuitem"]';

// 界面文案随运行 locale 变化；菜单项与操作条按中英文文本同时识别。
const COPY_PATH_LABELS = ["Copy path", "复制路径"];
const PIN_LABELS = ["Pin task", "Unpin task", "置顶任务", "取消置顶任务"];
const GROUPED_ACTION_LABELS = [
  "Show file tree",
  "显示文件树",
  "Move to top",
  "移动到顶部",
  "Close",
  "关闭",
];
// 分组行的关闭按钮始终挂载，用它确认操作条已经随悬停或键盘焦点出现。
const GROUPED_CLOSE_LABELS = ["Close", "关闭"];

type SidebarView = "projects" | "grouped";

interface TaskRowActionState {
  archiveExists: boolean;
  archiveVisible: boolean;
  actionGroupExists: boolean;
  groupedActionLabels: string[];
  pinCount: number;
  pinVisibleCount: number;
  rowExists: boolean;
}

interface ArchiveButtonState {
  confirming: boolean;
  exists: boolean;
  visible: boolean;
}

function taskRowSelector(taskId: string, view: SidebarView): string {
  const rowSelector = `[data-testid="${testId(TID_TASK_ITEM, taskId)}"]`;
  return view === "grouped" ? `${GROUPED_VIEW_SELECTOR} ${rowSelector}` : rowSelector;
}

async function seedConversationTask(marker: string, replyToken: string): Promise<string> {
  await prepareV4ConversationE2E();
  await sendV4Prompt(`${marker} 建立任务行右键菜单与悬停操作条会话`);
  await waitForV4TimelineContaining(replyToken, 45_000);
  await waitForV4Pane(
    (snapshot) => Boolean(snapshot.sessionId && snapshot.sessionId !== "draft"),
    "候选会话没有建立正式 task",
    45_000,
  );
  const sessionId = (await getV4PaneSnapshot()).sessionId;
  if (!sessionId || sessionId === "draft") {
    throw new Error(`候选会话缺少 taskId: ${String(sessionId)}`);
  }
  return sessionId;
}

async function waitForTaskRow(taskId: string, view: SidebarView) {
  const row = $(taskRowSelector(taskId, view));
  await row.waitForDisplayed({
    timeout: 30_000,
    timeoutMsg: `侧栏没有显示目标任务行: ${taskId} (${view})`,
  });
}

/** 与 TSL43 相同：通过视图菜单切换到按分组视图。 */
async function switchSidebarView(view: "projects" | "grouped") {
  await $('[data-testid="sidebar-view-menu"]').click();
  const item = $(`[data-testid="sidebar-view-${view}"]`);
  await item.waitForDisplayed({ timeout: 15_000 });
  await item.click();
  await item.waitForExist({ reverse: true, timeout: 15_000 });
}

/** 把指针移到会话主区域，真实触发任务行的 mouseleave。 */
async function movePointerAwayFromTaskRow() {
  const sessionPane = $(`[data-testid="${testId(TID_V4_SESSION_PANE, V4_MAIN_PANE_ID)}"]`);
  await sessionPane.waitForDisplayed({
    timeout: 15_000,
    timeoutMsg: "会话主区域没有显示，无法把鼠标移出任务行",
  });
  await sessionPane.moveTo({ xOffset: 20, yOffset: 20 });
}

async function openRowContextMenu(taskId: string, view: SidebarView, unreadIndicator = false) {
  const row = $(taskRowSelector(taskId, view));
  const target = unreadIndicator ? row.$('[data-unread-indicator="true"]') : row;
  await target.waitForDisplayed({ timeout: 15_000 });
  // 使用真实右键，保留 Radix 与浏览器原有的聚焦、关闭回焦时序。
  await target.click({ button: "right" });
  await browser.waitUntil(
    () =>
      browser.execute(
        (selector) => document.querySelectorAll(selector).length > 0,
        CONTEXT_MENU_ITEM_SELECTOR,
      ),
    { timeout: 15_000, timeoutMsg: `右键后没有出现任务行菜单: ${taskId} (${view})` },
  );
}

async function waitForContextMenuClosed(taskId: string) {
  await browser.waitUntil(
    () =>
      browser.execute(
        (selector) => document.querySelectorAll(selector).length === 0,
        CONTEXT_MENU_ITEM_SELECTOR,
      ),
    { timeout: 15_000, timeoutMsg: `任务行菜单没有关闭: ${taskId}` },
  );
}

async function clickContextMenuItem(labels: string[]) {
  await browser.waitUntil(
    () =>
      browser.execute(
        (menuLabels) =>
          Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).some(
            (item) =>
              menuLabels.includes((item.textContent ?? "").trim()) &&
              item.getClientRects().length > 0,
          ),
        labels,
      ),
    { timeout: 15_000, timeoutMsg: `任务行菜单没有出现: ${labels.join(" / ")}` },
  );
  const clicked = await browser.execute((menuLabels) => {
    const item = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(
      (candidate) => menuLabels.includes((candidate.textContent ?? "").trim()),
    );
    item?.click();
    return Boolean(item);
  }, labels);
  expect(clicked).toBe(true);
}

/** 行外点击：与归档确认的行外取消同一口径，向 body 派发真实 PointerEvent。 */
async function closeContextMenuByOutsidePress() {
  await browser.execute(() => {
    document.body.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        composed: true,
        button: 0,
        pointerId: 1,
        pointerType: "mouse",
      }),
    );
    document.body.click();
  });
}

async function readTaskRowActionState(
  taskId: string,
  view: SidebarView,
): Promise<TaskRowActionState> {
  return browser.execute(
    (rowSelector, archiveTestId, pinLabels, actionLabels) => {
      const emptyState: TaskRowActionState = {
        archiveExists: false,
        archiveVisible: false,
        actionGroupExists: false,
        groupedActionLabels: [],
        pinCount: 0,
        pinVisibleCount: 0,
        rowExists: false,
      };
      const row = document.querySelector<HTMLElement>(rowSelector);
      if (!row) {
        return emptyState;
      }
      const isVisible = (element: HTMLElement) => {
        const style = window.getComputedStyle(element);
        const rect = element.getBoundingClientRect();
        return (
          style.display !== "none" &&
          style.visibility !== "hidden" &&
          rect.width > 0 &&
          rect.height > 0
        );
      };
      const buttons = Array.from(row.querySelectorAll<HTMLElement>("button[aria-label]"));
      const pinButtons = buttons.filter((button) =>
        pinLabels.includes((button.getAttribute("aria-label") ?? "").trim()),
      );
      const groupedButtons = buttons.filter((button) =>
        actionLabels.includes((button.getAttribute("aria-label") ?? "").trim()),
      );
      const archive = row.querySelector<HTMLElement>(`[data-testid="${archiveTestId}"]`);
      return {
        archiveExists: Boolean(archive),
        archiveVisible: archive ? isVisible(archive) : false,
        actionGroupExists: Boolean(row.querySelector('[data-task-row-actions="true"]')),
        groupedActionLabels: groupedButtons
          .filter(isVisible)
          .map((button) => (button.getAttribute("aria-label") ?? "").trim()),
        pinCount: pinButtons.length,
        pinVisibleCount: pinButtons.filter(isVisible).length,
        rowExists: true,
      };
    },
    taskRowSelector(taskId, view),
    testId(TID_TASK_ARCHIVE, taskId),
    PIN_LABELS,
    GROUPED_ACTION_LABELS,
  );
}

async function waitForProjectRowActionsAbsent(taskId: string) {
  await browser.waitUntil(
    async () => {
      const state = await readTaskRowActionState(taskId, "projects");
      return (
        state.rowExists &&
        !state.archiveExists &&
        !state.actionGroupExists &&
        state.pinCount === 0
      );
    },
    { timeout: 15_000, timeoutMsg: `菜单关闭并移出后任务行仍有置顶/归档操作: ${taskId}` },
  );
}

async function waitForProjectRowActionsPresent(taskId: string) {
  await browser.waitUntil(
    async () => {
      const state = await readTaskRowActionState(taskId, "projects");
      return state.archiveExists && state.archiveVisible && state.pinVisibleCount > 0;
    },
    { timeout: 15_000, timeoutMsg: `任务行没有显示置顶/归档操作条: ${taskId}` },
  );
}

async function waitForGroupedRowActionsAbsent(taskId: string) {
  await browser.waitUntil(
    async () => {
      const state = await readTaskRowActionState(taskId, "grouped");
      return state.rowExists && state.groupedActionLabels.length === 0;
    },
    { timeout: 15_000, timeoutMsg: `菜单关闭并移出后分组任务行仍有操作按钮: ${taskId}` },
  );
}

async function waitForGroupedRowActionsPresent(taskId: string) {
  await browser.waitUntil(
    async () => {
      const state = await readTaskRowActionState(taskId, "grouped");
      return state.groupedActionLabels.some((label) => GROUPED_CLOSE_LABELS.includes(label));
    },
    { timeout: 15_000, timeoutMsg: `分组任务行没有显示操作按钮: ${taskId}` },
  );
}

async function hoverTaskRow(taskId: string, view: SidebarView) {
  const row = $(taskRowSelector(taskId, view));
  await row.waitForDisplayed({ timeout: 15_000 });
  await row.moveTo();
}

async function resetRowInteraction(taskId: string, view: SidebarView) {
  await movePointerAwayFromTaskRow();
  await browser.execute(() => {
    const active = document.activeElement;
    if (active instanceof HTMLElement) {
      active.blur();
    }
  });
  if (view === "projects") {
    await waitForProjectRowActionsAbsent(taskId);
  } else {
    await waitForGroupedRowActionsAbsent(taskId);
  }
}

/** 真实按 Tab 导航到任务行，不用 focus()/click() 代替键盘流程。 */
async function focusRowByTab(taskId: string, view: SidebarView) {
  const selector = taskRowSelector(taskId, view);
  for (let index = 0; index < 240; index += 1) {
    await browser.keys("Tab");
    const matched = await browser.execute(
      (rowSelector) => {
        const active = document.activeElement;
        return Boolean(active && active.matches(rowSelector) && active.matches(":focus-visible"));
      },
      selector,
    );
    if (matched) {
      return;
    }
  }
  const diagnostic = await browser.execute(
    (rowSelector) => ({
      activeTag: document.activeElement?.tagName ?? null,
      activeTestId: document.activeElement?.getAttribute("data-testid") ?? null,
      rowCount: document.querySelectorAll(rowSelector).length,
    }),
    selector,
  );
  throw new Error(`Tab 没有把真实键盘焦点移到任务行: ${selector}; ${JSON.stringify(diagnostic)}`);
}

async function readArchiveButtonState(taskId: string): Promise<ArchiveButtonState> {
  return browser.execute(
    (archiveTestId) => {
      const button = document.querySelector<HTMLElement>(`[data-testid="${archiveTestId}"]`);
      if (!button) {
        return {
          confirming: Boolean(document.querySelector("[data-archive-confirming-task-id]")),
          exists: false,
          visible: false,
        };
      }
      const style = window.getComputedStyle(button);
      const rect = button.getBoundingClientRect();
      return {
        confirming: Boolean(button.closest("[data-archive-confirming-task-id]")),
        exists: true,
        visible:
          style.display !== "none" &&
          style.visibility !== "hidden" &&
          rect.width > 0 &&
          rect.height > 0,
      };
    },
    testId(TID_TASK_ARCHIVE, taskId),
  );
}

async function waitForArchiveButtonState(
  taskId: string,
  predicate: (state: ArchiveButtonState) => boolean,
  timeoutMsg: string,
) {
  await browser.waitUntil(async () => predicate(await readArchiveButtonState(taskId)), {
    timeout: 15_000,
    timeoutMsg,
  });
}

async function taskRowHasUnreadIndicator(taskId: string): Promise<boolean> {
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

async function waitForTaskUnreadIndicator(taskId: string, expected: boolean, timeoutMsg: string) {
  await browser.waitUntil(async () => (await taskRowHasUnreadIndicator(taskId)) === expected, {
    timeout: 15_000,
    timeoutMsg,
  });
}

describe("TSL44：会话任务行右键菜单与悬停操作条", () => {
  after(async () => {
    await browser.electron.restoreAllMocks();
    await clearAppData();
  });

  it("按项目视图：右键菜单三种关闭方式移出鼠标后不残留操作条，Tab 焦点显示操作条，归档确认保留，普通悬停正常", async function () {
    this.timeout(CASE_TIMEOUT_MS);

    const taskId = await seedConversationTask(PROJECT_SEED_MARKER, PROJECT_REPLY_TOKEN);
    await waitForTaskRow(taskId, "projects");
    await waitForTaskUnreadIndicator(taskId, true, "会话完成后没有显示蓝点");
    await resetRowInteraction(taskId, "projects");

    // 用同一会话覆盖行与蓝点上的真实右键，复用既有回放夹具。
    const closeActions = [
      closeContextMenuByOutsidePress,
      () => clickContextMenuItem(COPY_PATH_LABELS),
      () => browser.keys("Escape"),
    ];
    for (const unreadIndicator of [false, true]) {
      for (const close of closeActions) {
        await openRowContextMenu(taskId, "projects", unreadIndicator);
        await close();
        await waitForContextMenuClosed(taskId);
        await movePointerAwayFromTaskRow();
        await waitForProjectRowActionsAbsent(taskId);
        await waitForTaskUnreadIndicator(taskId, true, "关闭菜单后未读标记丢失");
      }
    }

    // 4. 真实 Tab 键盘焦点：操作条出现。
    await resetRowInteraction(taskId, "projects");
    await focusRowByTab(taskId, "projects");
    await waitForProjectRowActionsPresent(taskId);

    // 5. 归档二次确认：首次点击后进入确认态，鼠标移出仍保留，Escape 取消。
    await resetRowInteraction(taskId, "projects");
    await hoverTaskRow(taskId, "projects");
    await waitForProjectRowActionsPresent(taskId);
    await $(`[data-testid="${testId(TID_TASK_ARCHIVE, taskId)}"]`).click();
    await waitForArchiveButtonState(
      taskId,
      (state) => state.confirming && state.visible,
      "首次点击归档后没有进入二次确认",
    );
    await movePointerAwayFromTaskRow();
    await waitForArchiveButtonState(
      taskId,
      (state) => state.confirming && state.visible,
      "鼠标移出任务行后归档确认按钮消失",
    );
    await browser.keys("Escape");
    await waitForArchiveButtonState(
      taskId,
      (state) => !state.confirming && !state.exists,
      "Escape 没有取消归档二次确认",
    );

    // 6. 普通悬停回归：悬停显示操作条，移出隐藏。
    await resetRowInteraction(taskId, "projects");
    await hoverTaskRow(taskId, "projects");
    await waitForProjectRowActionsPresent(taskId);
    await movePointerAwayFromTaskRow();
    await waitForProjectRowActionsAbsent(taskId);
  });

  it("按分组视图：右键菜单关闭并移出鼠标后不残留行操作，Tab 焦点仍显示操作条", async function () {
    this.timeout(CASE_TIMEOUT_MS);

    const taskId = await seedConversationTask(GROUPED_SEED_MARKER, GROUPED_REPLY_TOKEN);
    await switchSidebarView("grouped");
    await waitForTaskRow(taskId, "grouped");
    await resetRowInteraction(taskId, "grouped");

    // 右键 → 点外部关闭 → 鼠标离开行：分组行操作不残留。
    await openRowContextMenu(taskId, "grouped");
    await closeContextMenuByOutsidePress();
    await waitForContextMenuClosed(taskId);
    await movePointerAwayFromTaskRow();
    await waitForGroupedRowActionsAbsent(taskId);

    // 右键 → 菜单项关闭 → 鼠标离开行：不残留。
    await openRowContextMenu(taskId, "grouped");
    await clickContextMenuItem(COPY_PATH_LABELS);
    await waitForContextMenuClosed(taskId);
    await movePointerAwayFromTaskRow();
    await waitForGroupedRowActionsAbsent(taskId);

    // 右键 → Escape 关闭 → 鼠标离开行：不残留。
    await openRowContextMenu(taskId, "grouped");
    await browser.keys("Escape");
    await waitForContextMenuClosed(taskId);
    await movePointerAwayFromTaskRow();
    await waitForGroupedRowActionsAbsent(taskId);

    // 真实 Tab 键盘焦点：分组行操作出现。
    await resetRowInteraction(taskId, "grouped");
    await focusRowByTab(taskId, "grouped");
    await waitForGroupedRowActionsPresent(taskId);

    // 普通悬停回归：悬停显示操作，移出隐藏。
    await resetRowInteraction(taskId, "grouped");
    await hoverTaskRow(taskId, "grouped");
    await waitForGroupedRowActionsPresent(taskId);
    await movePointerAwayFromTaskRow();
    await waitForGroupedRowActionsAbsent(taskId);
  });
});
