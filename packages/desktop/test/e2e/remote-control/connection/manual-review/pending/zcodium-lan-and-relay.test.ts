import type { WebRemoteControlStatus } from "@zcode/shared";

async function remoteStatus(): Promise<WebRemoteControlStatus> {
  const json = await browser.execute(async () => {
    const bridge = (
      window as Window & {
        zcode?: { getWebRemoteControlStatus(): Promise<unknown> };
      }
    ).zcode;
    if (!bridge) throw new Error("缺少桌面远控接口");
    return JSON.stringify(await bridge.getWebRemoteControlStatus());
  });
  return JSON.parse(json) as WebRemoteControlStatus;
}

// ZC4-RC-02 / RC-03：候选要求隔离用户目录、无中继配置、同网私有 IPv4 及桌面内置手机页面。
describe("ZCodium 手机远控连接方式", () => {
  it("默认显示 LAN 二维码，切换缺密钥的中继不保留旧二维码，最后可以返回 LAN", async function () {
    this.timeout(90_000);
    const trigger = $(
      'button[aria-label="Mobile remote control"], button[aria-label="移动端远程控制"]',
    );
    await browser.waitUntil(
      async () => {
        if (await $('[data-testid="onboarding-page"]').isDisplayed()) await browser.keys("Escape");
        return trigger.isDisplayed();
      },
      { timeout: 45_000, timeoutMsg: "未进入有远控入口的工作区" },
    );
    expect((await remoteStatus()).status).toBe("idle");
    await trigger.click();
    const qr = $('[data-testid="web-remote-control-scan-card"] img');
    await qr.waitForDisplayed({ timeout: 20_000 });
    const first = await remoteStatus();
    const url = new URL(first.qrUrl ?? "");
    expect(first.connectionMode).toBe("lan");
    expect(url.protocol).toBe("http:");
    expect(url.pathname).toBe("/remote/v4");
    expect(new URLSearchParams(url.hash.slice(1)).get("pair")).toHaveLength(43);
    // LAN listener 服务的是同版本的真实静态页，而不是 Vite 开发端口。
    url.hash = "";
    const landing = await fetch(url, { signal: AbortSignal.timeout(5000) });
    expect(landing.ok).toBe(true);
    expect(landing.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    await landing.arrayBuffer();

    // Escape 只关弹窗，不停止监听；重新打开必须保留同一个 SID 和二维码。
    await browser.keys("Escape");
    await qr.waitForDisplayed({ reverse: true });
    await trigger.click();
    await qr.waitForDisplayed({ timeout: 20_000 });
    expect((await remoteStatus()).sessionId).toBe(first.sessionId);
    expect((await remoteStatus()).qrUrl === first.qrUrl).toBe(true);

    await $('[data-testid="web-remote-control-mode-relay"]').click();
    await $('[data-testid="web-remote-control-relay-origin"]').setValue("https://relay.invalid");
    await $('[data-testid="web-remote-control-relay-connect"]').click();
    await $('[data-testid="web-remote-control-relay-configuration"]').waitForDisplayed();
    expect((await remoteStatus()).relayConfigurationIssue).toBe("missing-device-key");
    expect(await qr.isExisting()).toBe(false);
    expect(
      await fetch(url, { signal: AbortSignal.timeout(2000) }).then(
        () => false,
        () => true,
      ),
    ).toBe(true);

    await $('[data-testid="web-remote-control-mode-lan"]').click();
    await qr.waitForDisplayed({ timeout: 20_000 });
    const second = await remoteStatus();
    expect(second.sessionId).not.toBe(first.sessionId);
    const secondUrl = new URL(second.qrUrl ?? "");
    secondUrl.hash = "";
    await $('[data-testid="web-remote-control-stop"]').click();
    await browser.waitUntil(async () => (await remoteStatus()).status === "idle");
    expect(
      await fetch(secondUrl, { signal: AbortSignal.timeout(2000) }).then(
        () => false,
        () => true,
      ),
    ).toBe(true);
  });
});
