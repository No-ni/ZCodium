import { homedir } from "node:os";
import { join } from "node:path";

export function getDefaultSessionDbPath(): string {
  return join(process.env.ZCODE_DATA_BASE_DIR?.trim() || homedir(), ".zcodium", "cli", "db", "db.sqlite");
}
