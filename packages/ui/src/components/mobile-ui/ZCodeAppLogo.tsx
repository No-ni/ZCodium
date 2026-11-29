import type { ZCodeAppLogoProps } from "@/components/mobile-ui/contract.js";
import { cn } from "@/components/lib/utils.js";
import { ZCODIUM_APP_ICON_URL } from "@/components/ui/ZCodeAboutLogo.js";

/**
 * 桌面端同款 ZCodium 应用标志，自带底色，深浅主题通用。
 * 装饰性图片：调用方负责在旁边给出可读的品牌文字，避免屏幕阅读器重复朗读。
 */
export function ZCodeAppLogo({ className }: ZCodeAppLogoProps) {
  return (
    <img
      src={ZCODIUM_APP_ICON_URL}
      alt=""
      aria-hidden="true"
      draggable={false}
      // 稳定的测试/E2E 钩子：部署后资源 URL 可能被打包器改写，不能靠文件名断言。
      data-app-logo="zcode"
      className={cn("shrink-0 select-none object-contain", className)}
    />
  );
}
