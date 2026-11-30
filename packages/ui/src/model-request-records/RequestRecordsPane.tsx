import { useEffect, useState } from "react";
import { ChevronRightIcon, RefreshCwIcon } from "lucide-react";
import type {
  ModelRequestRecord,
  ModelRequestRecordCursor,
  ModelRequestRecordPage,
} from "@zcode/shared/model-request-records";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { useZCodeTaskService } from "@/hooks/useZCodeTaskService.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

const EMPTY = "—";
// 宽栏共享列轨道，让耗时和状态按实际内容占宽，不必为每张卡片预留固定空列。
// 查询用 em 随界面字号缩放，避免长状态或放大文字时挤没模型列。
const RECORD_SUBGRID =
  "@min-[50em]/requests:col-span-full @min-[50em]/requests:grid @min-[50em]/requests:grid-cols-subgrid";
const SIZE_UNITS = ["B", "KB", "MB", "GB"] as const;
const SIZE_UNIT_DIVISOR = 1024;
const SIZE_UNIT_PROMOTION_THRESHOLD = 1_000;

function makeFormatters(locale: string) {
  const number = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });
  const percent = new Intl.NumberFormat(locale, {
    style: "percent",
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });
  const date = new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "medium" });
  const time = new Intl.DateTimeFormat(locale, { timeStyle: "medium" });
  return {
    number: (value?: number) => (value === undefined ? EMPTY : number.format(value)),
    percent: (value?: number) => (value === undefined ? EMPTY : percent.format(value)),
    size(value?: number) {
      if (value === undefined) return EMPTY;
      let rendered = value;
      let unit = 0;
      // 沿用 1024 换算，只提前切换显示单位，避免请求体一栏出现四位数 KB。
      while (Math.abs(rendered) >= SIZE_UNIT_PROMOTION_THRESHOLD && unit < SIZE_UNITS.length - 1) {
        unit++;
        rendered /= SIZE_UNIT_DIVISOR;
      }
      return `${number.format(rendered)} ${SIZE_UNITS[unit]}`;
    },
    duration(ms?: number) {
      if (ms === undefined) return EMPTY;
      return ms < 1_000 ? `${number.format(ms)} ms` : `${number.format(ms / 1_000)} s`;
    },
    date: (at: number) => date.format(at),
    time: (at: number) => time.format(at),
  };
}

type Seek = { stack: readonly ModelRequestRecordCursor[] };
type Result = {
  taskId: string;
  service: ReturnType<typeof useZCodeTaskService>;
  seek: Seek;
  page: ModelRequestRecordPage | null;
};

export function RequestRecordsPane({
  taskId,
  workspacePath,
  workspaceIdentity,
  remoteSessionId,
  visible,
}: {
  taskId: string;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  visible: boolean;
}) {
  const { intl, locale } = useZCodeIntl();
  const service = useZCodeTaskService(workspacePath, remoteSessionId, workspaceIdentity);
  const [seek, setSeek] = useState<Seek>({ stack: [] });
  const [result, setResult] = useState<Result | null>(null);
  // 远端连接换代与 effect cleanup 之间可能先渲染一帧；旧 Host 的结果不能作为新连接的投影。
  const current =
    result?.taskId === taskId && result.seek === seek && result.service === service ? result : null;
  const page = current?.page;
  const format = makeFormatters(locale);
  const t = (name: string, values?: Record<string, string | number>) =>
    intl.formatMessage({ id: `requestRecords.${name}` }, values);

  useEffect(() => {
    if (!visible) return;
    let active = true;
    // 旧 Host 的缺失方法与网络失败用同一净化后的错误状态。
    void Promise.resolve()
      .then(() => service.getModelRequestRecords({ taskId, before: seek.stack.at(-1) }))
      .then(
        (value) => {
          if (active) setResult({ taskId, service, seek, page: value });
        },
        () => {
          if (active) setResult({ taskId, service, seek, page: null });
        },
      );
    return () => {
      active = false;
    };
  }, [service, seek, taskId, visible]);

  const summary = page?.summary;
  const refresh = t("refresh");
  return (
    <section
      aria-label={t("title")}
      data-testid="session-request-records-pane"
      className="@container/requests flex h-full min-h-0 min-w-0 flex-col text-ui-sm"
    >
      <div className="mx-2.5 mt-2 mb-1.5 flex min-h-8 shrink-0 items-center justify-between gap-2 rounded-lg border border-border/60 bg-tag px-2.5 py-0.5 text-foreground-subtle">
        {summary ? (
          <div
            className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-ui-sm tabular-nums"
            role="status"
            data-testid="session-request-records-summary"
          >
            <span className="font-medium text-foreground">
              {t("requests", { count: format.number(summary.requests) })}
            </span>
            <span>{t("retries", { count: format.number(summary.retries) })}</span>
            <span>{t("sent", { size: format.size(summary.sentBytes) })}</span>
            <span>{t("saved", { size: format.size(summary.savedBytes) })}</span>
          </div>
        ) : (
          <span role="status">{current ? t("error") : t("loading")}</span>
        )}
        <ControlHintTooltip title={refresh} side="bottom">
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={refresh}
            onClick={() => setSeek({ stack: [] })}
          >
            <RefreshCwIcon className="size-3" aria-hidden="true" />
          </Button>
        </ControlHintTooltip>
      </div>
      {summary?.incomplete ? (
        <p role="status" className="px-3 py-1 text-foreground-subtle">
          {t("incomplete")}
        </p>
      ) : null}
      {page?.records.length ? (
        <div className="min-h-0 flex-1 overflow-y-auto px-2.5 pb-2 @min-[50em]/requests:grid @min-[50em]/requests:auto-rows-max @min-[50em]/requests:grid-cols-[minmax(5em,max-content)_minmax(0,1fr)_minmax(11em,1fr)_max-content_max-content_fit-content(7em)_calc(1.25rem+1px)] @min-[50em]/requests:gap-x-2.5">
          <div
            aria-hidden="true"
            className={`sticky top-0 z-10 hidden border-x border-transparent bg-background px-2 py-1.5 text-ui-xs leading-tight font-medium text-foreground-subtle ${RECORD_SUBGRID}`}
          >
            <span>{t("time")}</span>
            <span className="truncate" title={t("model")}>
              {t("model")}
            </span>
            <span>{t("body")}</span>
            <span className="truncate text-right" title={t("cacheRate")}>
              {t("cacheRate")}
            </span>
            <span className="text-right" title={t("timing")}>
              {t("timing")}
            </span>
            <span className="text-right">{t("status")}</span>
            <span className="size-3 justify-self-end" />
          </div>
          <ul aria-label={t("title")} className={`space-y-1 ${RECORD_SUBGRID}`}>
            {page.records.map((record) => (
              <li key={record.id} className={RECORD_SUBGRID}>
                <RequestRecordRow record={record} format={format} t={t} />
              </li>
            ))}
          </ul>
        </div>
      ) : page ? (
        <p className="px-3 py-5 text-foreground-subtle">{t("empty")}</p>
      ) : null}
      {seek.stack.length || page?.next ? (
        <nav
          aria-label={t("pagination")}
          className="flex items-center justify-end gap-1 border-t px-2 py-1"
        >
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={!seek.stack.length}
            onClick={() => setSeek({ stack: seek.stack.slice(0, -1) })}
          >
            {t("newer")}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={!page?.next}
            onClick={() => {
              if (page?.next) setSeek({ stack: [...seek.stack, page.next] });
            }}
          >
            {t("older")}
          </Button>
        </nav>
      ) : null}
    </section>
  );
}

function RequestRecordRow({
  record,
  format,
  t,
}: {
  record: ModelRequestRecord;
  format: ReturnType<typeof makeFormatters>;
  t: (name: string, values?: Record<string, string | number>) => string;
}) {
  const encoding = t(`encoding.${record.encoding}`);
  const { originalBytes, sentBytes } = record;
  const change =
    originalBytes && sentBytes !== undefined
      ? ((sentBytes - originalBytes) / originalBytes) * 100
      : undefined;
  const compression =
    change === undefined
      ? encoding
      : `${encoding} · ${change > 0 ? "+" : ""}${format.number(change)}%`;
  const requestSize = `${format.size(originalBytes)} → ${format.size(sentBytes)}`;
  const outcome = t(`outcome.${record.outcome}`);
  const status =
    record.outcome === "ok" || record.outcome === "http-error"
      ? (record.httpStatus ?? outcome)
      : outcome;
  const started = format.date(record.startedAt);
  const provider = record.providerName ?? record.provider;
  const purpose = record.purpose;
  const firstText = format.duration(record.firstTextMs);
  const totalTime = format.duration(record.totalMs);
  const cacheRate = format.percent(record.cacheHitRate);
  const speed =
    record.tokensPerSecond === undefined ? EMPTY : `${format.number(record.tokensPerSecond)} t/s`;

  // 按整列内容垂直居中，避免双行列把时间、缓存率或单行状态留在卡片上沿。
  return (
    <details
      className={`group/request overflow-hidden rounded-lg border border-border/60 bg-card open:border-border @min-[50em]/requests:[&::details-content]:col-span-full ${RECORD_SUBGRID}`}
      data-testid="session-request-record-row"
    >
      <summary
        className={`grid min-h-9 w-full cursor-interaction list-none grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] items-center gap-x-2 gap-y-2 rounded-[inherit] px-2 py-2 text-left leading-tight tabular-nums hover:bg-hover focus-visible:outline focus-visible:-outline-offset-1 focus-visible:outline-ring group-open/request:bg-hover @min-[50em]/requests:gap-x-[normal] @min-[50em]/requests:gap-y-0 @min-[50em]/requests:py-1 [&::-webkit-details-marker]:hidden ${RECORD_SUBGRID}`}
        data-testid="session-request-record-summary"
      >
        <time
          dateTime={new Date(record.startedAt).toISOString()}
          title={started}
          className="order-1 min-w-0 truncate text-foreground-subtle"
        >
          {format.time(record.startedAt)}
        </time>
        <span className="order-4 col-span-3 min-w-0 @min-[50em]/requests:order-2 @min-[50em]/requests:col-span-1">
          <span className="block truncate font-medium" title={record.model}>
            {record.model}
          </span>
          <span className="block truncate text-ui-xs text-foreground-subtle" title={provider}>
            {provider}
          </span>
        </span>
        <span className="order-5 col-span-3 grid min-w-0 grid-cols-[minmax(0,1fr)_fit-content(23%)_fit-content(30%)] gap-x-3 border-t border-border/60 pt-1.5 @min-[50em]/requests:contents">
          <span className="min-w-0 @min-[50em]/requests:order-3">
            <span className="block text-ui-xs wrap-anywhere text-foreground-subtle @min-[50em]/requests:sr-only">
              {t("body")}
            </span>
            <span className="block wrap-anywhere" title={requestSize}>
              {requestSize}
            </span>
            <span
              className="block text-ui-xs wrap-anywhere text-foreground-subtle"
              title={compression}
            >
              {compression}
            </span>
          </span>
          <span className="min-w-0 text-right @min-[50em]/requests:order-4">
            <span
              className="block truncate text-ui-xs text-foreground-subtle @min-[50em]/requests:sr-only"
              title={t("cacheRate")}
            >
              {t("cacheRate")}
            </span>
            <span
              className={`block truncate${record.cacheHitRate === undefined ? " text-foreground-subtle" : ""}`}
              title={cacheRate}
              data-testid="session-request-record-cache-rate"
            >
              {cacheRate}
            </span>
          </span>
          <span className="min-w-0 text-right @min-[50em]/requests:order-5">
            <span
              className="block truncate text-ui-xs text-foreground-subtle @min-[50em]/requests:sr-only"
              title={t("timing")}
            >
              {t("timing")}
            </span>
            <span className="block truncate" title={firstText}>
              {firstText}
            </span>
            <span className="block truncate text-ui-xs text-foreground-subtle" title={totalTime}>
              {totalTime}
            </span>
          </span>
        </span>
        <span className="order-2 flex min-w-0 flex-wrap items-center justify-end gap-x-1.5 text-right @min-[50em]/requests:order-6 @min-[50em]/requests:flex-col @min-[50em]/requests:items-end">
          <span className="flex min-w-0 max-w-full items-center gap-1">
            <span
              className={typeof status === "number" ? "shrink-0" : "min-w-0 truncate"}
              title={outcome}
            >
              {status}
            </span>
            {purpose ? (
              <Badge
                variant="secondary"
                className="h-auto min-w-0 shrink bg-tag px-1 py-0 leading-none font-normal text-foreground-subtle"
                title={t(`purpose.${purpose}`)}
              >
                <span className="truncate" aria-hidden="true">
                  {t(`purposeShort.${purpose}`)}
                </span>
                <span className="sr-only">{t(`purpose.${purpose}`)}</span>
              </Badge>
            ) : null}
          </span>
          {record.retry ? (
            <span className="max-w-full truncate text-ui-xs text-foreground-subtle">
              {t("retry")}
            </span>
          ) : null}
        </span>
        <ChevronRightIcon
          className="order-3 size-3 self-center justify-self-end text-foreground-subtle transition-transform motion-reduce:transition-none group-open/request:rotate-90 @min-[50em]/requests:order-7"
          aria-hidden="true"
        />
      </summary>
      <div
        className="mx-2 mt-0.5 border-t border-border/60 px-0.5 pt-1.5 pb-2 @min-[50em]/requests:col-span-full"
        data-testid="session-request-record-details"
      >
        <dl className="grid grid-cols-2 gap-x-3 gap-y-1.5 tabular-nums @min-[30rem]/requests:grid-cols-4">
          <Metric
            label={t("sendTime")}
            hint={t("sendTimeHint")}
            value={
              record.sendMs === undefined ? t("sendTimeMissing") : format.duration(record.sendMs)
            }
          />
          <Metric label={t("speed")} value={speed} />
          <Metric
            label={t("images")}
            value={`${format.number(record.imageCount)} / ${format.size(record.imageBytes)}`}
          />
          <Metric label={t("response")} value={format.size(record.responseBytes)} />
        </dl>
        <p className="mt-1 text-ui-xs text-foreground-subtle">
          {started} · {outcome}
        </p>
      </div>
    </details>
  );
}

function Metric({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div title={hint}>
      <dt className="text-ui-xs text-foreground-subtle">{label}</dt>
      <dd>{value}</dd>
    </div>
  );
}
