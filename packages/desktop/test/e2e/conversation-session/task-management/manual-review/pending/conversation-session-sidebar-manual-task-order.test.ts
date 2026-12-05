import { resolveE2EStorageRoot } from "#e2e/helpers/e2e-runtime-paths";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { TID_TASK_ITEM, testId } from "@zcode/shared/test-ids";
import { clearAppData, clickTestIdByWebDriver } from "#e2e/helpers/desktop-app";
import {
  getV4PaneSnapshot,
  prepareV4ConversationE2E,
  selectV4TaskById,
  sendV4Prompt,
  startNewV4Draft,
  waitForV4Pane,
  waitForV4TimelineContaining,
} from "#e2e/helpers/v4-conversation";
import { ensureUpstreamProviderForE2E } from "#e2e/helpers/upstream-provider";

const CASE_TIMEOUT_MS = 240_000;
const REPLY_MARKER = {
  a: "MANUAL_ORDER_A_OK",
  b: "MANUAL_ORDER_B_OK",
  c: "MANUAL_ORDER_C_OK",
  update: "MANUAL_ORDER_B_UPDATE_OK",
} as const;

/**
 * 组织类区域手动排序：区内拖动是唯一改顺序的方式，位置持久化到 Host `tasks.sort_order`，
 * 时间更新不再让行跳顶；时间线视图仍按时间排，不受手动顺序影响。
 */
describe("TSL：侧栏组织区域任务手动排序", () => {
  after(async () => {
    await browser.electron.restoreAllMocks();
    await clearAppData();
  });

  it("拖到同区域另一任务上方后顺序固定，时间更新不重排，时间线仍按时间", async function () {
    this.timeout(CASE_TIMEOUT_MS);

    await prepareV4ConversationE2E();
    // pending case 独立跑时 app data 每次重建；显式选择 replay provider，避免草稿停在
    // 未鉴权 builtin provider 让发送按钮一直禁用。
    await ensureUpstreamProviderForE2E();

    const taskA = await seedTask("E2E_MANUAL_ORDER_A_SEED", REPLY_MARKER.a);
    const taskB = await seedTask("E2E_MANUAL_ORDER_B_SEED", REPLY_MARKER.b);
    const taskC = await seedTask("E2E_MANUAL_ORDER_C_SEED", REPLY_MARKER.c);

    // 新任务落所在区域顶部：后建的 C 在最前，先建的 A 在最后。
    await waitForSidebarOrder([taskC, taskB, taskA], "新任务没有插入组织区域顶部");

    // 回归目标：旧接线只有项目节点是放置目标，拖到同区域另一任务上会冒泡成一次
    // “移动到原项目”的无效提交，顺序纹丝不动。
    await dragTaskRowOnto(taskA, taskC, "before");
    await waitForSidebarOrder([taskA, taskC, taskB], "区内拖动没有改变任务顺序");
    await waitForPersistedOrder([taskA, taskC, taskB], "手动顺序没有写入 tasks-index.sort_order");

    // 位置稳定：给排在最后的 B 追加一轮对话，updatedAt 前进但不得跳顶。
    await selectV4TaskById(taskB);
    await sendV4Prompt(`E2E_MANUAL_ORDER_B_UPDATE: Reply with exactly "${REPLY_MARKER.update}".`);
    await waitForV4TimelineContaining(REPLY_MARKER.update, 45_000);
    await waitForSidebarOrder([taskA, taskC, taskB], "时间更新把手动顺序冲掉了");
    await waitForPersistedOrder([taskA, taskC, taskB], "时间更新改写了 sort_order");

    // 时间类视图不读手动顺序：最近更新过的 B 必须排在最前。
    await switchSidebarView("timeline");
    await waitForSidebarOrder(
      [taskB, taskC, taskA],
      "时间线视图没有按最近更新排序（手动顺序泄漏到时间视图）",
    );

    // 切回组织视图仍是用户手动排好的顺序。
    await switchSidebarView("projects");
    await waitForSidebarOrder([taskA, taskC, taskB], "切回组织视图后手动顺序丢失");
  });
});

async function seedTask(marker: string, reply: string): Promise<string> {
  await startNewV4Draft();
  await sendV4Prompt(`${marker}: Reply with exactly "${reply}".`);
  await waitForV4TimelineContaining(reply, 45_000);
  await waitForV4Pane(
    (snapshot) => Boolean(snapshot.sessionId && snapshot.sessionId !== "draft"),
    `手动排序 case 没有建立正式 session: ${marker}`,
    45_000,
  );
  const taskId = (await getV4PaneSnapshot()).sessionId;
  if (!taskId || taskId === "draft") {
    throw new Error(`手动排序 case 缺少 taskId: ${String(taskId)}`);
  }
  await waitForSidebarRow(taskId);
  return taskId;
}

async function switchSidebarView(view: "projects" | "timeline") {
  // 修复原因（TSL45）：Radix DropdownMenu trigger 依赖 pointerdown 手势，clickTestIdByDom
  // 只派发 element.click()，菜单根本不会打开，timeline 项被误报缺失。改用真实 WebDriver
  // 指针链（与 TSL44 switchSidebarView 同一写法），trigger 与菜单项都走真实点击。
  await clickTestIdByWebDriver("sidebar-view-menu", {
    timeout: 15_000,
    timeoutMsg: "侧栏视图菜单不可点击",
  });
  await clickTestIdByWebDriver(`sidebar-view-${view}`, {
    timeout: 15_000,
    timeoutMsg: `侧栏视图菜单没有 ${view} 入口`,
  });
}

async function waitForSidebarRow(taskId: string) {
  await browser.waitUntil(
    () =>
      browser.execute(
        (id) => Boolean(document.querySelector(`[data-task-order-row="${id}"]`)),
        taskId,
      ),
    { timeout: 30_000, timeoutMsg: `侧栏没有出现任务行: ${taskId}` },
  );
}

async function readSidebarOrder(): Promise<string[]> {
  return browser.execute(() =>
    Array.from(document.querySelectorAll<HTMLElement>("[data-task-order-row]")).map(
      (row) => row.dataset.taskOrderRow ?? "",
    ),
  );
}

async function waitForSidebarOrder(expected: string[], timeoutMsg: string) {
  await browser.waitUntil(
    async () => {
      const actual = await readSidebarOrder();
      // 只比较本 case 建立的三行；侧栏可能还有其它历史行。
      const filtered = actual.filter((id) => expected.includes(id));
      return (
        filtered.length === expected.length && filtered.every((id, index) => id === expected[index])
      );
    },
    { timeout: 20_000, timeoutMsg },
  );
}

async function waitForPersistedOrder(expected: string[], timeoutMsg: string) {
  await browser.waitUntil(
    () => {
      const orders = expected.map((taskId) => readTaskSortOrder(taskId));
      return orders.every((value, index) => value === index);
    },
    { timeout: 20_000, timeoutMsg },
  );
}

function readTaskSortOrder(taskId: string): number | null | undefined {
  const db = new DatabaseSync(join(resolveE2EStorageRoot(), "v2", "tasks-index.sqlite"));
  try {
    const row = db.prepare("select sort_order from tasks where task_id = ?").get(taskId) as
      | { sort_order?: number | null }
      | undefined;
    return row?.sort_order;
  } finally {
    db.close();
  }
}

/**
 * 用真实 DataTransfer 走完整 HTML5 拖拽序列：源行 dragstart 由 UI 自己填 payload，
 * 目标行上半 = before、下半 = after，与手动排序的落点语义一致。
 */
async function dragTaskRowOnto(sourceTaskId: string, targetTaskId: string, side: "before" | "after") {
  const dragged = await browser.execute(
    (sourceTestId, targetTestId, dropSide) => {
      const source = document.querySelector<HTMLElement>(`[data-testid="${sourceTestId}"]`);
      const target = document
        .querySelector<HTMLElement>(`[data-testid="${targetTestId}"]`)
        ?.closest<HTMLElement>("[data-task-order-row]");
      if (!source || !target) return false;
      const dataTransfer = new DataTransfer();
      const fire = (element: HTMLElement, type: string, clientY: number) => {
        const rect = element.getBoundingClientRect();
        element.dispatchEvent(
          new DragEvent(type, {
            bubbles: true,
            cancelable: true,
            dataTransfer,
            clientX: rect.left + rect.width / 2,
            clientY,
          }),
        );
      };
      const sourceRect = source.getBoundingClientRect();
      const sourceY = sourceRect.top + sourceRect.height / 2;
      fire(source, "dragstart", sourceY);
      const targetRect = target.getBoundingClientRect();
      const targetY = dropSide === "before" ? targetRect.top + 1 : targetRect.bottom - 1;
      fire(target, "dragenter", targetY);
      fire(target, "dragover", targetY);
      fire(target, "drop", targetY);
      fire(source, "dragend", sourceY);
      return true;
    },
    testId(TID_TASK_ITEM, sourceTaskId),
    testId(TID_TASK_ITEM, targetTaskId),
    side,
  );
  expect(dragged).toBe(true);
}