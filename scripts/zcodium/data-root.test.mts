import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { getAppConfigDir, getZCodeDataRootDir } from "../../packages/services/src/paths.ts";
import { getDefaultSessionDbPath } from "../../apps/zcode-cli/packages/adapters/src/storage/session-store/paths.ts";
import { resolveManagedWorktreeRoot } from "../../packages/shared/src/managed-worktree/layout.ts";
import { DefaultRuntimeConfig } from "../../apps/zcode-cli/packages/contracts/src/config/index.ts";

test("Host, CLI session fallback and managed worktrees resolve the ZCodium root", () => {
  const base = process.env.ZCODE_DATA_BASE_DIR;
  assert.ok(base && base.includes(".zcodium-validation"));
  const root = join(base, ".zcodium");
  assert.equal(getZCodeDataRootDir(), root);
  assert.equal(getAppConfigDir(), join(root, "v2"));
  assert.equal(resolveManagedWorktreeRoot(base), join(root, "worktrees"));
  assert.equal(getDefaultSessionDbPath(), join(root, "cli", "db", "db.sqlite"));
  assert.equal(DefaultRuntimeConfig.storage.dir, "~/.zcodium");
});
