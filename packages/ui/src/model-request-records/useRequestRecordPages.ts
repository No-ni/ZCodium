import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { isProxyMethodNotFoundError } from "@zcode/rpc";
import {
  compareModelRequestRecords,
  type ModelRequestRecordCursor,
  type ModelRequestRecordPage,
  type ModelRequestRecordQuery,
} from "@zcode/shared/model-request-records";

type RecordReader = {
  getModelRequestRecords(query: ModelRequestRecordQuery): Promise<ModelRequestRecordPage>;
};

type ReadResult = { page?: ModelRequestRecordPage; error?: true; animate?: boolean };
const EMPTY_RESULT: ReadResult = {};
const ACTIVE_INTERVAL = 700;
const IDLE_INTERVAL = 1_500;
const RETRY_INTERVAL = 3_000;
const MAX_RETRY_INTERVAL = 15_000;

const subscribeVisibility = (listener: () => void) => {
  document.addEventListener("visibilitychange", listener);
  return () => document.removeEventListener("visibilitychange", listener);
};
const isDocumentVisible = () => !document.hidden;
const serverVisible = () => true;

// 旧 Host 缺少服务端筛选：至少过滤实际行、不伪造全量统计，保留其游标继续向前读。
export function legacyRequestRecordWindow(
  page: ModelRequestRecordPage,
  query: ModelRequestRecordQuery,
) {
  const limit = query.limit ?? 30;
  const visible = page.records.filter((row) => query.includeAuxiliary || !row.purpose);
  const records = visible.slice(0, limit);
  const last = records.at(-1);
  return {
    ...page,
    records,
    next: last && visible.length > limit ? { id: last.id, startedAt: last.startedAt } : page.next,
  };
}

export function requestRecordRows(page?: ModelRequestRecordPage) {
  const records = page?.records ?? [];
  const committed = new Set(records.map(({ id }) => id));
  return [...records, ...(page?.active?.filter(({ id }) => !committed.has(id)) ?? [])].sort(
    compareModelRequestRecords,
  );
}

export function useRequestRecordPages(
  service: RecordReader,
  query: ModelRequestRecordQuery,
  before: ModelRequestRecordCursor | undefined,
  paneVisible: boolean,
) {
  const documentVisible = useSyncExternalStore(
    subscribeVisibility,
    isDocumentVisible,
    serverVisible,
  );
  const visible = paneVisible && documentVisible;
  const [latest, setLatest] = useState<{ query: ModelRequestRecordQuery; value: ReadResult }>();
  const [history, setHistory] = useState<{
    query: ModelRequestRecordQuery;
    cursor: ModelRequestRecordCursor;
    value: ReadResult;
  }>();
  const latestCache = useRef(latest);
  const refreshLatest = useRef<() => void>(undefined);
  const refreshHistory = useRef<() => void>(undefined);
  const latestInFlight = useRef<{
    query: ModelRequestRecordQuery;
    promise: Promise<ModelRequestRecordPage>;
  }>(undefined);

  useEffect(() => {
    if (!visible) return;
    let disposed = false;
    let running = false;
    let retryDelay = RETRY_INTERVAL;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let value = latestCache.current?.query === query ? latestCache.current.value : EMPTY_RESULT;
    const publish = (next: ReadResult) => {
      if (value === next) return;
      value = next;
      const result = { query, value };
      latestCache.current = result;
      setLatest(result);
    };
    async function fetchLatest(force: boolean) {
      if (disposed || running) return;
      running = true;
      clearTimeout(timer);
      let methodUnavailable = false;
      try {
        const previous = latestInFlight.current;
        const promise =
          previous?.query === query
            ? previous.promise
            : Promise.resolve().then(() =>
                service.getModelRequestRecords({
                  ...query,
                  ifNoneMatch: force ? undefined : value.page?.revision,
                }),
              );
        const entry = { query, promise };
        latestInFlight.current = entry;
        const page = await promise.finally(() => {
          if (latestInFlight.current === entry) latestInFlight.current = undefined;
        });
        if (disposed) return;
        retryDelay = RETRY_INTERVAL;
        if (!page.unchanged)
          publish({
            page: page.revision ? page : legacyRequestRecordWindow(page, query),
            animate: !force && !value.error,
          });
        else if (value.error) publish({ page: value.page });
      } catch (error) {
        methodUnavailable = isProxyMethodNotFoundError(error, "getModelRequestRecords");
        if (!disposed && !value.error) publish({ page: value.page, error: true });
      } finally {
        running = false;
        // 首次查询暂时失败时还没有版本字段，不能因此丢掉自动恢复；明确缺少方法或已知旧 Host 才停。
        if (
          !disposed &&
          !methodUnavailable &&
          (value.page?.revision || (!value.page && value.error))
        ) {
          const interval = value.error
            ? retryDelay
            : value.page?.activeCount
              ? ACTIVE_INTERVAL
              : IDLE_INTERVAL;
          if (value.error) retryDelay = Math.min(retryDelay * 2, MAX_RETRY_INTERVAL);
          timer = setTimeout(() => {
            void fetchLatest(false);
          }, interval);
        }
      }
    }
    refreshLatest.current = () => {
      retryDelay = RETRY_INTERVAL;
      void fetchLatest(true);
    };
    void fetchLatest(true);
    return () => {
      disposed = true;
      clearTimeout(timer);
      refreshLatest.current = undefined;
    };
  }, [query, service, visible]);

  const liveSupported = latest?.query === query && Boolean(latest.value.page?.revision);
  useEffect(() => {
    if (!before || !visible) return;
    const cursor = before;
    let disposed = false;
    let running = false;
    async function fetchHistory() {
      if (running || disposed) return;
      running = true;
      try {
        const page = await service.getModelRequestRecords({ ...query, before: cursor });
        if (!disposed)
          setHistory({
            query,
            cursor,
            value: { page: liveSupported ? page : legacyRequestRecordWindow(page, query) },
          });
      } catch {
        if (!disposed)
          setHistory((previous) => ({
            query,
            cursor,
            value: {
              error: true,
              page:
                previous?.query === query && previous.cursor === cursor
                  ? previous.value.page
                  : undefined,
            },
          }));
      } finally {
        running = false;
      }
    }
    refreshHistory.current = () => {
      void fetchHistory();
    };
    void fetchHistory();
    return () => {
      disposed = true;
      refreshHistory.current = undefined;
    };
  }, [before, liveSupported, query, service, visible]);

  return {
    latest: latest?.query === query ? latest.value : EMPTY_RESULT,
    history: history?.query === query && history.cursor === before ? history.value : EMPTY_RESULT,
    refresh: () => {
      refreshLatest.current?.();
      refreshHistory.current?.();
    },
  };
}
