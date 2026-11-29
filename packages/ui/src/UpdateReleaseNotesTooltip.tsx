import type { ReactNode } from "react";
import { Streamdown } from "streamdown";
import { MessageResponse } from "@/components/ai-elements/message.js";
import { cn } from "@/components/lib/utils.js";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip.js";

function releaseLink(value: string | undefined): string | undefined {
  const url = value ? URL.parse(value) : null;
  return url?.protocol === "https:" && !url.username && !url.password ? url.href : undefined;
}

export function GitHubReleaseNotesMarkdown({
  markdown,
  onOpenExternalUrl,
}: {
  markdown: string;
  onOpenExternalUrl?: (url: string) => void;
}) {
  // 发布页正文是外部输入：不加载图片，不解析原始 HTML，不允许文件或应用协议。
  return (
    <Streamdown
      mode="static"
      controls={false}
      skipHtml
      rehypePlugins={[]}
      disallowedElements={["img"]}
      urlTransform={releaseLink}
      className="text-ui-sm text-foreground [&_h1]:text-ui-lg [&_h2]:text-ui-base [&_h3]:text-ui-base"
      components={{
        img: () => null,
        a: ({ children, href }) => {
          const url = releaseLink(href);
          if (!url || !onOpenExternalUrl) return <span>{children}</span>;
          return (
            <a
              href={url}
              className="text-link underline"
              onClick={(event) => {
                event.preventDefault();
                onOpenExternalUrl(url);
              }}
            >
              {children}
            </a>
          );
        },
      }}
    >
      {markdown}
    </Streamdown>
  );
}

export function UpdateReleaseNotesTooltip({
  children,
  locale,
  onOpenExternalUrl,
  releaseDateLabel,
  releaseNotesMarkdown,
  releaseNotesTitle,
  github = false,
}: {
  children: ReactNode;
  locale: string;
  onOpenExternalUrl: (url: string) => void;
  releaseDateLabel: string | null;
  releaseNotesMarkdown: string;
  releaseNotesTitle: string;
  github?: boolean;
}) {
  return (
    <TooltipProvider
      // Bugfix：更新日志浮层需要允许鼠标从按钮移入内容；不能继承侧栏提示的不可悬停配置。
      alwaysDelay={false}
      disableHoverableContent={false}
    >
      <Tooltip key={`${locale}:${releaseNotesTitle}`}>
        <TooltipTrigger asChild>{children}</TooltipTrigger>
        <TooltipContent
          side="bottom"
          align="start"
          sideOffset={4}
          className="w-96 max-w-[calc(100vw-2rem)] flex-col items-start gap-2 rounded-xl border-popover-border bg-popover px-4 py-3 text-left text-popover-foreground shadow-md"
        >
          <div className="flex w-full min-w-0 items-start justify-between gap-3">
            <div className="min-w-0">
              <div className="truncate text-ui-sm font-medium leading-5 text-foreground">
                {releaseNotesTitle}
              </div>
              {releaseDateLabel ? (
                <div className="text-ui-sm leading-4 text-foreground-subtle">
                  {releaseDateLabel}
                </div>
              ) : null}
            </div>
          </div>
          <div className="max-h-72 w-full overflow-y-auto border-t border-border pt-2">
            {github ? (
              <GitHubReleaseNotesMarkdown
                markdown={releaseNotesMarkdown}
                onOpenExternalUrl={onOpenExternalUrl}
              />
            ) : (
              <MessageResponse
                className={cn(
                  "prose prose-sm max-w-none text-ui-sm leading-relaxed text-foreground dark:prose-invert",
                  "prose-headings:font-semibold prose-headings:tracking-tight",
                  "prose-h1:text-ui-lg prose-h2:text-ui-base prose-h3:text-ui-base",
                )}
                onOpenExternalUrl={onOpenExternalUrl}
              >
                {releaseNotesMarkdown}
              </MessageResponse>
            )}
          </div>
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}
