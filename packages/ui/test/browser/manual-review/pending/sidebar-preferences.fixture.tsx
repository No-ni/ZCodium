import { useState } from "react";
import { createRoot } from "react-dom/client";
import { WorkspaceSidebarFooter } from "@/WorkspaceSidebarFooter.js";
import { WindowsTopLeftLogo } from "@/WindowsTopLeftLogo.js";
import { RootStartupLoading } from "@/root/RootStartupLoading.js";
import { ZCodeAppLogo } from "@/components/mobile-ui/index.js";
import { ZCodeIntlProvider } from "@/i18n/IntlProvider.js";
import { TooltipProvider } from "@/components/ui/tooltip.js";
import {
  setPendingSettingsUsageIntent,
  consumePendingSettingsSection,
} from "@/lib/settingsNavigation.js";
import "@/styles.css";

const params = new URLSearchParams(location.search);
const theme = params.get("theme") === "dark" ? "zai-dark" : "zai-light";
const locale = params.get("locale") === "en-US" ? "en-US" : "zh-CN";
const mobile = params.get("mobile") === "1";
document.documentElement.className = `theme-${theme}${theme === "zai-dark" ? " dark" : ""}`;

function SidebarPreferencesFixture() {
  const [screen, setScreen] = useState("workspace");
  return (
    <div className="relative flex h-dvh max-w-full flex-col justify-end bg-background text-foreground">
      <WindowsTopLeftLogo />
      <div className="absolute right-4 top-4 flex items-center gap-2">
        <ZCodeAppLogo className="size-5" /> ZCodium
      </div>
      <div className="pointer-events-none absolute inset-x-0 top-24 flex justify-center">
        <div className="h-32 w-32 overflow-hidden">
          <RootStartupLoading label="Loading ZCodium" />
        </div>
      </div>
      <div className="w-64 max-w-full bg-sidebar">
        <output data-testid="fixture-screen">{screen}</output>
        <WorkspaceSidebarFooter
          theme={theme}
          localeMenuValue={locale}
          onLocaleChange={() => {}}
          onThemeChange={() => {}}
          settingsButtonMode={screen === "workspace" ? "settings" : "back"}
          onSettingsButtonClick={() => setScreen(screen === "workspace" ? "settings" : "workspace")}
          onUsageClick={() => {
            if (screen === "workspace") {
              setPendingSettingsUsageIntent();
              setScreen(consumePendingSettingsSection());
            } else {
              setScreen("usage");
            }
          }}
          isDesktop={!mobile}
          workspacePath={mobile ? undefined : "fixture"}
        />
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <ZCodeIntlProvider initialLocale={locale}>
    <TooltipProvider>
      <SidebarPreferencesFixture />
    </TooltipProvider>
  </ZCodeIntlProvider>,
);
