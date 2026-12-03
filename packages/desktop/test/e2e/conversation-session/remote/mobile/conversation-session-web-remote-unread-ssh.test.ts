import { createMobileUnreadScenario } from "#e2e/helpers/web-remote-unread-scenario";

describe("E2E_MRO03: 实际 Web 查看与桌面唯一未读写者（SSH）", () => {
  const scenario = createMobileUnreadScenario();
  after(scenario.cleanup);
  it("MRO03 SSH：前台和离开时完成均置未读，主动点击清除所属 Source marker", scenario.ssh);
});
