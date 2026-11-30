import { randomUUID } from "node:crypto";
import {
  appendFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rename,
  rm,
  truncate,
  unlink,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  ModelRequestActiveRecord,
  ModelRequestPurpose,
  ModelRequestRecord,
} from "@zcode/shared/model-request-records";
import {
  appendModelRequestRecords,
  createModelRequestHistoryReader,
  mergeActiveModelRequestRecords,
} from "@zcode/shared/model-request-records/node";
import { describe, expect, it } from "vitest";

async function withHistoryFixture(run: (root: string) => Promise<void>): Promise<void> {
  const workspace = fileURLToPath(new URL("../../../../../", import.meta.url));
  const cache = join(workspace, ".cache");
  await mkdir(cache, { recursive: true });
  expect((await lstat(cache)).isSymbolicLink()).toBe(false);
  expect(await realpath(cache)).toBe(cache);
  const root = await mkdtemp(join(cache, "model-request-history-reader-"));
  try {
    await run(root);
  } finally {
    // 只清理当前用例在工作树内创建的夹具。
    if (dirname(await realpath(root)) === cache) await rm(root, { recursive: true, force: true });
  }
}

function row(
  startedAt: number,
  options: { purpose?: ModelRequestPurpose; retry?: boolean } = {},
): ModelRequestRecord {
  return {
    id: randomUUID(),
    startedAt,
    model: "fixture-model",
    provider: "fixture-provider",
    encoding: "gzip",
    outcome: "ok",
    totalMs: 1,
    retry: options.retry ?? false,
    purpose: options.purpose,
    originalBytes: options.purpose ? 120 : 7,
    sentBytes: options.purpose ? 20 : 10,
  };
}

const ordinaryRecent = { includeAuxiliary: false, limit: 30 } as const;

describe("incremental model request history", () => {
  it("filters before the page window and summary, while older cursors stay stable across appends", async () => {
    await withHistoryFixture(async (root) => {
      const sessionId = "history-filter-fixture";
      const rollout = join(root, "rollout");
      const debug = join(root, "debug");
      const reader = createModelRequestHistoryReader();
      const ordinary = Array.from({ length: 35 }, (_, i) => row(i + 1, { retry: i === 0 }));
      const titles = Array.from({ length: 40 }, (_, i) =>
        row(100 + i, { purpose: "title-generation", retry: true }),
      );
      const memory = Array.from({ length: 32 }, (_, i) =>
        row(200 + i, { purpose: "memory-summary" }),
      );
      await appendModelRequestRecords(rollout, sessionId, [...ordinary.slice(1, 20), ...titles]);
      // 模拟旧客户端写入了现行消费者不认识的用途；仍是普通记录。
      const [filename] = await readdir(rollout);
      const legacy = { ...ordinary[0], purpose: "legacy-unknown-purpose" };
      await appendFile(join(rollout, filename!), `${JSON.stringify(legacy)}\n`);
      await appendModelRequestRecords(debug, sessionId, [...ordinary.slice(20), ...memory]);
      const [first, combined] = await Promise.all([
        reader.read(root, sessionId, ordinaryRecent),
        reader.read(root, sessionId, { includeAuxiliary: true, limit: 50 }),
      ]);
      expect(first.records.map(({ id }) => id)).toEqual(
        ordinary
          .toReversed()
          .slice(0, 30)
          .map(({ id }) => id),
      );
      expect(first.next).toMatchObject({ id: ordinary[5]!.id, startedAt: 6 });
      expect(first.summary).toEqual({ requests: 35, retries: 1, sentBytes: 350, savedBytes: -105 });
      expect(combined.records).toHaveLength(50);
      expect(
        combined.records.slice(0, 32).every(({ purpose }) => purpose === "memory-summary"),
      ).toBe(true);
      expect(
        combined.records.slice(32).every(({ purpose }) => purpose === "title-generation"),
      ).toBe(true);
      expect(combined.summary).toEqual({
        requests: 107,
        retries: 41,
        sentBytes: 1790,
        savedBytes: 7095,
      });
      const expanded = await reader.read(root, sessionId, { includeAuxiliary: true, limit: 100 });
      expect(expanded.records).toHaveLength(100);
      expect(expanded.next).toMatchObject({ id: ordinary[7]!.id, startedAt: 8 });
      expect(await reader.read(root, sessionId)).toEqual(expanded);

      const newest = row(300);
      await appendModelRequestRecords(rollout, sessionId, [newest]);
      const [latest, older] = await Promise.all([
        reader.read(root, sessionId, ordinaryRecent),
        reader.read(root, sessionId, { ...ordinaryRecent, before: first.next! }),
      ]);
      expect(latest.records).toHaveLength(30);
      expect(latest.records[0]?.id).toBe(newest.id);
      expect(older.records.map(({ id }) => id)).toEqual(
        ordinary
          .slice(0, 5)
          .toReversed()
          .map(({ id }) => id),
      );
      expect(older.next).toBeUndefined();
      expect(latest.summary).toEqual({
        requests: 36,
        retries: 1,
        sentBytes: 360,
        savedBytes: -108,
      });
      expect(older.summary).toEqual(latest.summary);
      expect(latest.revision).not.toBe(first.revision);
      expect(
        (await reader.read(root, "history-filter-fixture-fork", ordinaryRecent)).records,
      ).toEqual([]);
    });
  });

  it("deduplicates overlapping in-flight and committed IDs before applying the current window", async () => {
    await withHistoryFixture(async (root) => {
      const sessionId = "history-active-overlap-fixture";
      const entries = Array.from({ length: 30 }, (_, i) => row(i + 1));
      await appendModelRequestRecords(join(root, "rollout"), sessionId, entries);
      const reader = createModelRequestHistoryReader();
      const history = await reader.read(root, sessionId, ordinaryRecent);
      const pending = ({
        outcome: _outcome,
        totalMs: _totalMs,
        ...entry
      }: ModelRequestRecord): ModelRequestActiveRecord => ({ ...entry, outcome: "pending" });
      const newest = pending(row(31));
      const oldest = pending(row(0));
      const title = pending(row(32, { purpose: "title-generation" }));
      const justCommitted = pending(entries.at(-1)!);
      const merged = mergeActiveModelRequestRecords(
        history,
        [oldest, title, newest, justCommitted],
        ordinaryRecent,
      );
      expect(merged.active).toEqual([newest]);
      expect(merged.activeCount).toBe(2);
      expect(merged.records).toHaveLength(29);
      expect(merged.records[0]).toMatchObject({ id: justCommitted.id, outcome: "ok" });
      expect(merged.summary).toEqual(history.summary);
      expect(merged.next).toMatchObject({ id: entries[1]!.id, startedAt: 2 });
      const earlier = await reader.read(root, sessionId, {
        ...ordinaryRecent,
        before: merged.next!,
      });
      expect(earlier.records.map(({ id }) => id)).toEqual([entries[0]!.id]);
    });
  });

  it("recovers appended rows after corrupt tails and resets replaced, truncated and deleted logs", async () => {
    await withHistoryFixture(async (root) => {
      const sessionId = "history-file-reset-fixture";
      const debug = join(root, "debug");
      const rollout = join(root, "rollout");
      const replacementDir = join(root, "replacement");
      const reader = createModelRequestHistoryReader();
      const baseline = row(1);
      const otherMode = row(2);
      await appendModelRequestRecords(rollout, sessionId, [baseline]);
      await appendModelRequestRecords(debug, sessionId, [otherMode]);
      const filename = (await readdir(rollout))[0]!;
      const file = join(rollout, filename);
      const records = () => reader.read(root, sessionId, ordinaryRecent);
      const initial = await records();
      expect(initial.records.map(({ id }) => id)).toEqual([otherMode.id, baseline.id]);
      expect((await records()).revision).toBe(initial.revision);

      await appendFile(file, '{"id":"fixture-interrupted');
      const torn = await records();
      expect(torn.summary).toEqual({ ...initial.summary, incomplete: true });
      const next = row(3);
      await appendModelRequestRecords(rollout, sessionId, [next]);
      const recovered = await records();
      expect(recovered.records.map(({ id }) => id)).toEqual([next.id, otherMode.id, baseline.id]);
      expect(recovered.summary).toEqual({
        requests: 3,
        retries: 0,
        sentBytes: 30,
        savedBytes: -9,
        incomplete: true,
      });
      expect(recovered.revision).not.toBe(initial.revision);

      const fresh = [row(4), row(5), row(6)];
      await appendModelRequestRecords(replacementDir, sessionId, fresh);
      // 替换文件更长：不能仅将大小增加当作原文件追加。
      // Windows 上覆盖式 rename 可能冲突；两步之间不执行查询，仍验证缓存识别新文件。
      await unlink(file);
      await rename(join(replacementDir, filename), file);
      const replaced = await records();
      expect(replaced.records.map(({ id }) => id)).toEqual(
        [...fresh.toReversed(), otherMode].map(({ id }) => id),
      );
      expect(replaced.summary).toEqual({ requests: 4, retries: 0, sentBytes: 40, savedBytes: -12 });
      expect(replaced.revision).not.toBe(recovered.revision);

      await truncate(file, 0);
      const truncated = await records();
      expect(truncated.records.map(({ id }) => id)).toEqual([otherMode.id]);
      expect(truncated.summary).toEqual({ requests: 1, retries: 0, sentBytes: 10, savedBytes: -3 });
      await appendModelRequestRecords(rollout, sessionId, [baseline]);
      expect((await records()).records.map(({ id }) => id)).toEqual([otherMode.id, baseline.id]);
      await unlink(file);
      expect((await records()).summary).toEqual(truncated.summary);
    });
  });
});
