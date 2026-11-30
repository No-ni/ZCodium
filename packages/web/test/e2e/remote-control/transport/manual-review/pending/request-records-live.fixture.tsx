import { createContext, useContext } from "react";
import { createRoot } from "react-dom/client";
import type { Locale } from "@zcode/shared";
import type {
  ModelRequestRecordEntry,
  ModelRequestRecordPage,
  ModelRequestRecordQuery,
} from "@zcode/shared/model-request-records";
import { TooltipProvider } from "@/components/ui/tooltip.js";
import { ZCodeIntlProvider } from "@/i18n/IntlProvider.js";
import { RequestRecordsPane } from "@/model-request-records/RequestRecordsPane.js";

type Query = ModelRequestRecordQuery;
type Row = ModelRequestRecordEntry;
type Page = ModelRequestRecordPage;
type Control = { visible: boolean; task: string; host: string; locale: Locale; dark: boolean };
type Waiter = { task: string; done: Promise<void>; release: () => void };

const epoch = Date.UTC(2026, 10, 30, 8);
const summary = (records: readonly Row[]) => ({
  requests: records.length,
  retries: records.filter((row) => row.retry).length,
  sentBytes: records.reduce((sum, row) => sum + (row.sentBytes ?? 0), 0),
  savedBytes: 0,
});

function row(n: number, outcome: Row["outcome"] = "ok", purpose?: Row["purpose"]): Row {
  const base = {
    id: `req-${n}`,
    startedAt: epoch + n * 1000,
    model: `mock-model-${n}`,
    provider: "fixture-provider",
    encoding: "off" as const,
    originalBytes: 1024,
    sentBytes: 1024,
    retry: outcome === "http-error",
    purpose,
  };
  if (outcome === "pending") return { ...base, outcome };
  return { ...base, outcome, totalMs: 2300, ...(outcome === "ok" ? { cacheHitRate: 2 / 3 } : {}) };
}

const controls: Control = {
  visible: true,
  task: "A",
  host: "current",
  locale: "en-US",
  dark: false,
};
const data = new Map<string, { revision: number; rows: Row[] }>();
const holds = new Map<string, Waiter>();
const failures = new Set<string>();
const requests: { host: string; query: Query }[] = [];
const emptyPage: Page = { records: [], summary: summary([]) };

function ledger(host: string, task: string) {
  const key = `${host}:${task}`;
  const existing = data.get(key);
  if (existing) return existing;
  const entry = { revision: 0, rows: [] as Row[] };
  data.set(key, entry);
  return entry;
}

function snapshot(host: string, query: Query): Page {
  const { rows, revision } = ledger(host, query.taskId);
  const ordered = [...rows].sort((a, b) => b.startedAt - a.startedAt || b.id.localeCompare(a.id));
  const legacy = host === "legacy";
  const filtered = ordered.filter((r) =>
    legacy ? r.outcome !== "pending" : query.includeAuxiliary || !r.purpose,
  );
  const finished = filtered.filter((r) => r.outcome !== "pending");
  const before = query.before;
  const eligible = before
    ? (legacy ? filtered : finished).filter(
        (r) =>
          r.startedAt < before.startedAt ||
          (r.startedAt === before.startedAt && r.id.localeCompare(before.id) < 0),
      )
    : filtered;
  const limit = legacy ? 100 : (query.limit ?? 30);
  const selected = eligible.slice(0, limit);
  const last = selected.at(-1);
  const next =
    last && eligible.length > limit ? { id: last.id, startedAt: last.startedAt } : undefined;
  const records = selected.filter((r) => r.outcome !== "pending");
  if (legacy) return { records, summary: summary(finished), next };
  const etag = `${host}:${query.taskId}:${revision}:${query.includeAuxiliary}:${limit}`;
  if (!query.before && query.ifNoneMatch === etag)
    return { ...emptyPage, unchanged: true, revision: etag };
  return {
    records,
    summary: summary(finished),
    next,
    active: selected.filter((r) => r.outcome === "pending"),
    activeCount: filtered.length - finished.length,
    revision: etag,
  };
}

function serviceFor(host: string) {
  return {
    async getModelRequestRecords(query: Query) {
      requests.push({ host, query });
      if (host === "unsupported") throw new Error("Method not found: getModelRequestRecords");
      if (failures.has(host)) throw new Error("fixture-disconnected");
      const waiter = holds.get(host);
      const result = snapshot(host, query);
      if (waiter?.task === query.taskId) await waiter.done;
      return result;
    },
  };
}

type Service = ReturnType<typeof serviceFor>;
const services = new Map<string, Service>();
const ServiceContext = createContext<Service | null>(null);

// 仅替换 TaskService 注入口；侧页、查询状态和动画均运行生产源码。
export function useFixtureTaskService() {
  const service = useContext(ServiceContext);
  if (!service) throw new Error("Missing fixture service");
  return service;
}

const element = document.getElementById("root");
if (!element) throw new Error("Missing fixture root");
const root = createRoot(element);
function render() {
  const { visible, task, host, locale, dark } = controls;
  document.documentElement.lang = locale;
  document.documentElement.className = dark ? "dark theme-zai-dark" : "theme-zai-light";
  let service = services.get(host);
  if (!service) {
    service = serviceFor(host);
    services.set(host, service);
  }
  root.render(
    <ZCodeIntlProvider key={locale} initialLocale={locale}>
      <TooltipProvider>
        <ServiceContext.Provider value={service}>
          <div hidden={!visible} className="h-full min-h-0">
            <RequestRecordsPane
              taskId={task}
              workspacePath="synthetic-workspace"
              workspaceIdentity="synthetic-identity"
              visible={visible}
            />
          </div>
        </ServiceContext.Provider>
      </TooltipProvider>
    </ZCodeIntlProvider>,
  );
}

function replace(host: string, task: string, apply: (rows: Row[]) => Row[]) {
  const entry = ledger(host, task);
  entry.rows = apply(entry.rows);
  entry.revision++;
}

Object.assign(window, {
  requestRecordsFixture: {
    controls,
    requests,
    configure(props: Partial<Control>) {
      Object.assign(controls, props);
      render();
    },
    seed(host: string, task: string, count: number, auxiliary: boolean) {
      replace(host, task, () =>
        Array.from({ length: count }, (_, i) => row(i + 1)).concat(
          auxiliary
            ? [row(count + 1, "ok", "title-generation"), row(count + 2, "ok", "memory-summary")]
            : [],
        ),
      );
    },
    put(host: string, task: string, additions: [number, Row["outcome"], Row["purpose"]?][]) {
      const upserts = additions.map(([n, outcome, purpose]) => row(n, outcome, purpose));
      replace(host, task, (rows) =>
        rows.filter((old) => !upserts.some((value) => value.id === old.id)).concat(upserts),
      );
    },
    fail(host: string, fail: boolean) {
      if (fail) failures.add(host);
      else failures.delete(host);
    },
    hold(host: string, task: string) {
      let release = () => {
        throw new Error("Uninitialized fixture hold");
      };
      const done = new Promise<void>((resolve) => {
        release = () => {
          resolve();
        };
      });
      holds.set(host, { task, done, release });
    },
    release(host: string) {
      holds.get(host)?.release();
      holds.delete(host);
    },
  },
});
