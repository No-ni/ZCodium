import type { ProcessIdleWindowFacts } from "./contract.js";
import { createProcessIdleWindow } from "./module.js";

export function prepareWithResidentSession() {
  const facts: ProcessIdleWindowFacts = {
    readBlockers: () => ["residentSessions"],
    onPrepared: () => undefined,
  };
  return createProcessIdleWindow(facts).prepare(5 * 60_000); // { safe: false, blockers: ["residentSessions"] }
}
