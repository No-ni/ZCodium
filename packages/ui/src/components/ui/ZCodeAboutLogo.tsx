import { cn } from "@/components/lib/utils.js";

// 应用身份图标不是模型 Provider 标识；桌面、引导、关于和手机共用同一张工作树资产。
export const ZCODIUM_APP_ICON_URL = new URL(
  "../../../../../public/logo/icons/512x512.png",
  import.meta.url,
).href;

export function ZCodeAboutLogo({ className }: { className?: string }) {
  return (
    <img
      src={ZCODIUM_APP_ICON_URL}
      alt=""
      draggable={false}
      className={cn("shrink-0 object-contain", className)}
    />
  );
}

export function ZCodeWordmarkLogo({ className }: { className?: string }) {
  return (
    <span className={cn("inline-flex items-center gap-2 text-ui-base font-semibold", className)}>
      <ZCodeAboutLogo className="size-5" />
      <span>ZCodium</span>
    </span>
  );
}
