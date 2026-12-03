import { createMobileUnreadScenario } from "#e2e/helpers/web-remote-unread-scenario";

describe("E2E_MRO03: 实际 Web 查看与桌面唯一未读写者", () => {
  const scenario = createMobileUnreadScenario();
  after(scenario.cleanup);
  it(
    "MRO03 本地：宽窄屏完成后均未读，重连保留 marker，主动点击清读，Web 首发晋升立即查看",
    scenario.local,
  );
  it(
    "MRO03 后台：原生 Chrome 后台完成写未读，恢复可见后保持，点击会话内容清读",
    scenario.background,
  );
});
