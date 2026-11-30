#!/usr/bin/env -S pnpm exec tsx
// 基线是实际迁移产物；校验旧列/主键/索引兼容，并要求 schema 变更显式更新可审阅基线。
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { TaskIndexRepo } from "../packages/services/src/session/taskIndexRepo.js";
import { AutomationRepo } from "../packages/services/src/session/automationRepo.js";
import { OffPeakTaskRepo } from "../packages/services/src/session/offPeakTaskRepo.js";
import { getTasksIndexDatabasePath, setDataBaseDir } from "../packages/services/src/paths.js";
import { SQLITE_MIGRATIONS } from "../apps/zcode-cli/packages/adapters/src/storage/session-store/migrations.js";
import { sqliteMigrations } from "../packages/shared/src/sqlite-migrations/index.js";
import { assertAdditiveSchema, dumpSqliteSchema } from "./sqlite-schema-contract.mjs";

// 3.x 数据库的项目账本用 time_applied，包括升级前已记下的迁移时间。
// 走真实事务及历史 ID 复制；成功升级及重开不应改动任务内容或旧记录。
async function checkLegacyProjectJournal(directory: string): Promise<void> {
  const db = new DatabaseSync(join(directory, "legacy-project-journal.sqlite"));
  try {
    const legacy = {
      id: "0008_fixture_legacy_id",
      appVersion: "3.16.3",
      sql: "CREATE TABLE tasks_fixture (id TEXT PRIMARY KEY, title TEXT NOT NULL)",
      touchedTables: ["tasks_fixture"],
    };
    const options = { database: "legacy_project_fixture", backupDirectories: [directory] };
    await sqliteMigrations.migrate(db, [legacy], {
      ...options,
      appliedAtColumn: "time_applied",
      now: () => 100,
    });
    db.exec("INSERT INTO tasks_fixture VALUES ('fixture-task', 'fixture title')");
    const old = db.prepare("SELECT * FROM schema_migration WHERE id=?").get(legacy.id);
    const alias = { ...legacy, id: "0009_fixture_current_id", previousIds: [legacy.id] };
    const pending = {
      id: "0010_fixture_worktree",
      appVersion: "4.1.3",
      sql: "ALTER TABLE tasks_fixture ADD COLUMN worktree_root TEXT",
      touchedTables: ["tasks_fixture"],
    };
    const migrations = [alias, pending];
    assert.deepEqual(
      (await sqliteMigrations.migrate(db, migrations, { ...options, now: () => 200 })).applied,
      [pending.id],
    );
    const final = db.prepare("SELECT * FROM schema_migration ORDER BY id").all();
    assert.deepEqual(final[0], old);
    assert.deepEqual({ ...final[1] }, { ...old, id: alias.id });
    assert.equal(final[2]?.time_applied, 200);
    assert(!Object.hasOwn(final[2]!, "applied_at"));
    assert.deepEqual((await sqliteMigrations.migrate(db, migrations, options)).applied, []);
    assert.deepEqual(db.prepare("SELECT * FROM schema_migration ORDER BY id").all(), final);
    assert.deepEqual({ ...db.prepare("SELECT * FROM tasks_fixture").get() }, {
      id: "fixture-task", title: "fixture title", worktree_root: null,
    });
    console.log("SQLite legacy project journal upgrades and reopens without rewriting old records");
  } finally {
    db.close();
  }
}

process.chdir(fileURLToPath(new URL("..", import.meta.url)));
const update = process.argv.includes("--update");
const base =
  process.env.CI_MERGE_REQUEST_DIFF_BASE_SHA || process.env.SQLITE_SCHEMA_BASE_REF || "HEAD";
const exec = promisify(execFile);
await exec("git", ["rev-parse", "--verify", `${base}^{commit}`]);
const directory = await mkdtemp(join(tmpdir(), "zcode-schema-check-"));
const cli = new DatabaseSync(":memory:");
setDataBaseDir(directory);
const repos = [new AutomationRepo(), new OffPeakTaskRepo(), new TaskIndexRepo()];
try {
  await checkLegacyProjectJournal(directory);
  for (const repo of repos) await repo.ensureReady();
  const app = new DatabaseSync(getTasksIndexDatabasePath(), { readOnly: true });
  let appSql: string;
  try {
    appSql = dumpSqliteSchema(app);
  } finally {
    app.close();
  }
  await sqliteMigrations.migrate(cli, SQLITE_MIGRATIONS, {
    database: "cli",
    backupDirectories: [directory],
    appliedAtColumn: "time_applied",
  });
  const schemas = [
    ["packages/services/src/project-storage/schema.baseline.sql", appSql],
    [
      "apps/zcode-cli/packages/adapters/src/storage/session-store/schema.baseline.sql",
      dumpSqliteSchema(cli),
    ],
  ];
  for (const [path, current] of schemas) {
    // 旧基线来自目标 git 状态；修改本地基线不能绕过只增约束。
    let previous: string | undefined;
    try {
      previous = (await exec("git", ["show", `${base}:${path}`])).stdout;
    } catch {
      /* 首次引入该库的基线时没有历史文件。 */
    }
    if (previous) assertAdditiveSchema(previous, current);
    if (update) await writeFile(path, current);
    else {
      const baseline = await readFile(path, "utf8");
      assertAdditiveSchema(baseline, current);
      assertAdditiveSchema(current, baseline);
      if (baseline !== current)
        throw new Error(`Schema baseline differs: ${path}; review then run pnpm db:schema:update`);
    }
    console.log(`SQLite schema compatible: ${path}`);
  }
} finally {
  for (const repo of repos.toReversed()) repo.close();
  cli.close();
  setDataBaseDir(null);
  await rm(directory, { recursive: true, force: true });
}
