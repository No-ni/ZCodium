import {
  ZCODE_PRODUCT_FLAVOR,
  ZCODE_ENV,
  ZCODE_AUTO_UPDATE_ENABLED,
  ZCODIUM_UPDATE_ORIGIN,
  ZCODIUM_CERTIFICATE_FREE_TRIAL,
  type ZCodeProductFlavor,
  type UpdateStatePayload,
} from "@zcode/shared";

// 更新入口跟随产品身份而不是后端环境：Preview 身份（含生产后端的 Preview）禁用更新器。
export function shouldShowDesktopUpdateEntry(
  flavor: ZCodeProductFlavor = ZCODE_PRODUCT_FLAVOR,
): boolean {
  return flavor === "production" || (flavor === "preview" && ZCODIUM_CERTIFICATE_FREE_TRIAL);
}

export function getDesktopUpdateSettingsMode({
  desktop,
  supportedGitHubPlatform,
}: {
  desktop: boolean;
  supportedGitHubPlatform: boolean;
}): "github" | "manifest" | null {
  if (!desktop || !shouldShowDesktopUpdateEntry() || ZCODIUM_CERTIFICATE_FREE_TRIAL) return null;
  if (ZCODIUM_UPDATE_ORIGIN) return ZCODE_AUTO_UPDATE_ENABLED ? "manifest" : null;
  return ZCODE_ENV === "production" && supportedGitHubPlatform ? "github" : null;
}

export function getUpdateMenuLabelId(state: UpdateStatePayload | null) {
  switch (state?.kind) {
    case "checking":
      return "desktopMenu.help.checkingForUpdates";
    case "update-available":
      return "desktopMenu.help.updateAvailableVersion";
    case "download-progress":
      return "desktopMenu.help.downloadingUpdateProgress";
    case "update-downloaded":
      return state.githubRelease?.delivery === "disk-image" ||
        state.githubRelease?.delivery === "manual-file"
        ? "desktopMenu.help.updateAvailableVersion"
        : "desktopMenu.help.restartToUpdate";
    case "idle":
    default:
      return "titleBar.menu.help.checkForUpdates";
  }
}

export function getUpdateMenuLabelValues(
  state: UpdateStatePayload | null,
): Record<string, string> | undefined {
  switch (state?.kind) {
    case "update-available":
    case "update-downloaded":
      return { version: state.version };
    case "download-progress":
      return { progress: state.progress };
    default:
      return undefined;
  }
}
