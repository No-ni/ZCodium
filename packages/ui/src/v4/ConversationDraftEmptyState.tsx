/**
 * 草稿态空态问候：时间问候语 + ZCodium Logo。
 * 自旧版 ChatView/ChatViewEmptyState.tsx 恢复（该组件随旧 ChatView 删除，
 * i18n key `chat.empty.greeting.*` 一直保留）；边界时刻自动换档逻辑保真。
 * 手机远控复用同一组件，但继续保留 20px 紧凑标题；桌面草稿首页才按标题自身宽度适配。
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { cn } from "@/components/lib/utils.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { useIsOfficeMode } from "@/hooks/useInterfaceMode.js";
import { logger } from "@/logger.js";

const GREETING_BOUNDARY_HOURS = [5, 9, 12, 14, 18, 23] as const;
const GREETING_MIN_FONT_SIZE_PX = 20;
const GREETING_MAX_FONT_SIZE_PX = 30;

export type ChatEmptyGreetingMessageId =
  | "chat.empty.greeting.morningEarly"
  | "chat.empty.greeting.morning"
  | "chat.empty.greeting.noon"
  | "chat.empty.greeting.afternoon"
  | "chat.empty.greeting.evening"
  | "chat.empty.greeting.lateNight";

export function getChatEmptyGreetingMessageId(date: Date = new Date()): ChatEmptyGreetingMessageId {
  const hour = date.getHours();

  if (hour >= 5 && hour < 9) return "chat.empty.greeting.morningEarly";
  if (hour >= 9 && hour < 12) return "chat.empty.greeting.morning";
  if (hour >= 12 && hour < 14) return "chat.empty.greeting.noon";
  if (hour >= 14 && hour < 18) return "chat.empty.greeting.afternoon";
  if (hour >= 18 && hour < 23) return "chat.empty.greeting.evening";

  return "chat.empty.greeting.lateNight";
}

export function getNextChatEmptyGreetingDelayMs(date: Date = new Date()) {
  const candidates = GREETING_BOUNDARY_HOURS.map((hour) => {
    const boundary = new Date(date);
    boundary.setHours(hour, 0, 0, 0);
    return boundary;
  });
  const tomorrowFirstBoundary = new Date(date);
  tomorrowFirstBoundary.setDate(tomorrowFirstBoundary.getDate() + 1);
  tomorrowFirstBoundary.setHours(GREETING_BOUNDARY_HOURS[0], 0, 0, 0);

  const nextBoundary =
    candidates.find((candidate) => candidate.getTime() > date.getTime()) ?? tomorrowFirstBoundary;

  return Math.max(1, nextBoundary.getTime() - date.getTime());
}

export function resolveGreetingFontSizePx({
  availableWidthPx,
  naturalTextWidthPx,
  compactForRemoteControl = false,
}: {
  availableWidthPx: number;
  naturalTextWidthPx: number;
  compactForRemoteControl?: boolean;
}) {
  if (compactForRemoteControl) {
    return GREETING_MIN_FONT_SIZE_PX;
  }
  if (
    !Number.isFinite(availableWidthPx) ||
    !Number.isFinite(naturalTextWidthPx) ||
    availableWidthPx <= 0 ||
    naturalTextWidthPx <= 0 ||
    availableWidthPx >= naturalTextWidthPx
  ) {
    return GREETING_MAX_FONT_SIZE_PX;
  }

  return Math.max(
    GREETING_MIN_FONT_SIZE_PX,
    Math.min(
      GREETING_MAX_FONT_SIZE_PX,
      Math.floor(GREETING_MAX_FONT_SIZE_PX * (availableWidthPx / naturalTextWidthPx)),
    ),
  );
}

export function ConversationDraftEmptyState({
  className,
  compactForRemoteControl = false,
}: {
  className?: string;
  compactForRemoteControl?: boolean;
}) {
  const { intl } = useZCodeIntl();
  const isOfficeMode = useIsOfficeMode();
  const [greetingDate, setGreetingDate] = useState(() => new Date());
  const greetingContainerRef = useRef<HTMLParagraphElement | null>(null);
  const greetingMeasurementRef = useRef<HTMLSpanElement | null>(null);
  const greeting = intl.formatMessage({
    id: isOfficeMode ? "chat.empty.greeting.office" : getChatEmptyGreetingMessageId(greetingDate),
  });

  useEffect(() => {
    const timeout = window.setTimeout(() => {
      setGreetingDate(new Date());
    }, getNextChatEmptyGreetingDelayMs(greetingDate));

    return () => {
      window.clearTimeout(timeout);
    };
  }, [greetingDate]);

  useLayoutEffect(() => {
    if (compactForRemoteControl) {
      return;
    }
    const container = greetingContainerRef.current;
    const measurement = greetingMeasurementRef.current;
    if (!container || !measurement) {
      return;
    }

    const measure = () => {
      const containerStyle = window.getComputedStyle(container);
      const horizontalPaddingPx =
        Number.parseFloat(containerStyle.paddingLeft) +
        Number.parseFloat(containerStyle.paddingRight);
      const availableWidthPx = Math.max(
        0,
        container.getBoundingClientRect().width - horizontalPaddingPx,
      );
      const naturalTextWidthPx = measurement.getBoundingClientRect().width;
      const nextFontSizePx = resolveGreetingFontSizePx({
        availableWidthPx,
        naturalTextWidthPx,
      });

      const nextFontSize = `${nextFontSizePx}px`;
      if (container.style.getPropertyValue("--v4-draft-greeting-font-size") === nextFontSize) {
        return;
      }
      // Bugfix：侧栏收窄时，RO → RAF → React state 会先画出旧字号的两行标题，
      // 把输入框推下再弹回。字号只属于 DOM 投影，必须在本次绘制前直接适配。
      container.style.setProperty("--v4-draft-greeting-font-size", nextFontSize);
      logger.debug("[v4-draft-greeting] 标题自身可用宽度变化，更新字号", {
        availableWidthPx: Math.round(availableWidthPx),
        naturalTextWidthPx: Math.round(naturalTextWidthPx),
        nextFontSizePx,
      });
    };

    measure();

    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", measure);
      return () => {
        window.removeEventListener("resize", measure);
      };
    }

    // 标题字号曾直接绑定整个视口宽度，最小窗口里文字两侧仍有大量空间却被
    // 强制缩到 20px。分别观察标题容器和 30px 原始文案，只在两者真实相撞时缩小。
    const observer = new ResizeObserver(measure);
    // 可见标题的高度会随字号改变；观察它会让同步适配反过来触发 RO 循环。
    // 隐藏测量区字号固定，分别提供可用宽度和原始文案宽度，不受适配结果影响。
    observer.observe(measurement.parentElement!);
    observer.observe(measurement);
    return () => {
      observer.disconnect();
    };
  }, [compactForRemoteControl, greeting]);

  return (
    <div
      className={cn(
        "relative mb-10 flex w-full max-w-2xl flex-col items-center justify-center gap-6 text-foreground sm:mb-8",
        className,
      )}
    >
      <div
        aria-hidden="true"
        className={cn(
          "pointer-events-none absolute left-1/2 top-1/2 aspect-[5/4] w-[min(72vw,25rem)] -mt-10",
          "-translate-x-1/2 -translate-y-1/2 text-foreground-subtlest",
        )}
      >
        <ZCodeEmptyStateLogo className="h-full w-full" />
      </div>
      <p
        ref={greetingContainerRef}
        data-v4-draft-greeting="true"
        className={cn(
          "relative z-10 w-full px-4 text-center font-medium text-foreground",
          compactForRemoteControl
            ? "text-xl/[1.2]"
            : "text-[length:var(--v4-draft-greeting-font-size,30px)]/[1.2]",
        )}
      >
        <span
          aria-hidden="true"
          className="pointer-events-none invisible absolute inset-x-4 whitespace-nowrap text-3xl/[1.2]"
        >
          <span ref={greetingMeasurementRef} className="inline-block">
            {greeting}
          </span>
        </span>
        <span>{greeting}</span>
      </p>
    </div>
  );
}

// 旧版自有珊瑚水印的轮廓，来自旧版 public/logo/watermark.png 的 alpha 描摹。
const ZCODIUM_WATERMARK_PATH =
  "M250.9 102.4c-12.9 4.6 -20.1 15 -19.4 28.2c0.3 8.5 3.3 14.4 16 32c30.1 41.4 34.2 48.9 39.1 71.9c1.4 6.5 1.4 28 0 34.6c-6.6 31.1 -31.7 56.4 -49.3 49.8c-18.4 -6.9 -20.1 -31 -3 -42.7c2.3 -1.6 8.5 -4.6 13.7 -6.6c16.4 -6.4 19.9 -8.6 23.1 -14.7c2.6 -5.2 2.9 -8.5 1.2 -12.9c-5.1 -12.7 -18.5 -14.2 -35.2 -4c-4.9 3.1 -9.4 3.9 -10.7 1.9c-0.3 -0.6 -0.7 -9.7 -0.9 -20.3c-0.2 -20.8 -0.5 -22.6 -8.2 -44.1c-10.3 -29 -20 -38.8 -37.6 -38.1c-19.5 0.8 -32.2 18.4 -26.1 36.2c2.2 6.6 4.7 9.7 13.5 16.8c12.5 10.1 17.1 16.8 20.4 29.2c1.5 5.8 1.6 28.4 0.1 35.9c-0.7 3.4 -1.3 7.1 -2.1 13c-0.4 2.2 -0.8 5.1 -1.1 6.5c-0.3 1.4 -0.5 5.4 -0.5 8.9c0 12.8 -4.3 13.6 -15.7 2.7c-9.6 -9.1 -14.2 -21.1 -14.8 -38.1c-0.7 -21 -6.9 -30 -22.2 -32.1c-18.8 -2.5 -31.9 12.3 -28.7 32.3c6.4 39.2 32.4 67.2 78 83.8c22 8.1 32.4 14.3 39.7 24c8.8 11.6 8.9 20 0.7 37c-3.9 8.2 -4.4 9 -13.9 24.2c-3 4.8 -5.7 9.1 -5.8 9.6c-0.2 0.4 8.3 0.6 18.9 0.5l19.3 -0.3l11.5 -17.1c6.4 -9.4 14.8 -22.5 18.6 -29c21.9 -37.1 41 -50.9 71.5 -51.9c11.5 -0.4 21.3 0.7 37.1 3.9c29.3 6.1 48.6 -5.4 43.5 -25.9c-2.5 -10 -10.2 -14 -26.6 -14l-12.5 0l-0.3 -2.6c-0.2 -1.9 1.4 -4.8 6.8 -11.5c9.2 -11.5 19.4 -26.7 21.7 -32.4c8.2 -20.5 -7.6 -37.4 -29.6 -31.5c-12.6 3.4 -22.1 15.9 -24.6 32.5c-2.3 14.8 -13.1 32.8 -24.9 41.6c-10.9 8.2 -14.1 5.7 -10.3 -7.9c4.8 -17.3 5.8 -24.4 5.6 -39.7c-0.2 -19.4 0 -21.6 2.1 -27.3c4.1 -10.9 12.8 -19.1 28.5 -26.8c20.8 -10.2 25.7 -32.8 9.6 -43.5c-11.8 -7.8 -27.3 -2.6 -43.6 14.6c-17.2 18.1 -28 13.2 -31.9 -14.5c-0.4 -2.2 -0.8 -5.1 -1.1 -6.5c-0.2 -1.4 -0.7 -4.3 -1 -6.5c-2.2 -15.2 -8.3 -24.8 -18.2 -28.5c-6.1 -2.3 -15 -2.6 -20.4 -0.6z";

function ZCodeEmptyStateLogo({ className }: { className?: string }) {
  // 沿用官方浅色主题那版的手法：内联矢量 + currentColor，由 DOM 同步绘制。
  // 不能改回位图蒙版——`mask-image` 指向 PNG 时，元素光栅化若早于图片解码完成，
  // Chromium 只画出当时已就绪的那一段轮廓，水印会缺掉半截并一直留到下次重绘。
  // 轮廓取自珊瑚单色 alpha 资产（public/logo/watermark.png）；应用图标是黑底 +
  // 白珊瑚的双色设计，整体压到 14% 透明度时白珊瑚会先消失，只剩一块灰方块，
  // 所以水印只用轮廓并跟随主题前景色。viewBox 与原资产同构，contain 由
  // preserveAspectRatio 默认值负责，水印的大小与位置和位图版完全一致。
  //
  // 底端渐隐：珊瑚墨迹底边比 composer 卡片顶边低约 5px（标题字号变化时 3~11px），
  // 而卡片只是 3% 的染色（bg-surface 带 alpha）、阴影还会从卡片顶边往上溢约 3px，
  // 否则那一小段珊瑚会画进输入框的染色/阴影里。渐隐到 78% 处全透明，比阴影带上沿
  // 还高约 9px；官方浅色那版 logo 也有同样的底端渐隐，rebrand 成珊瑚时漏掉了。
  return (
    <svg
      aria-hidden="true"
      data-v4-draft-logo="zcodium"
      viewBox="0 0 512 512"
      fill="currentColor"
      className={cn(
        "opacity-[0.14] dark:opacity-[0.2]",
        "[mask-image:linear-gradient(to_bottom,black_0%,black_60%,transparent_78%)]",
        "[mask-repeat:no-repeat] [mask-size:100%_100%]",
        "[-webkit-mask-image:linear-gradient(to_bottom,black_0%,black_60%,transparent_78%)]",
        "[-webkit-mask-repeat:no-repeat] [-webkit-mask-size:100%_100%]",
        className,
      )}
    >
      <path d={ZCODIUM_WATERMARK_PATH} />
    </svg>
  );
}
