import { describe, expect, it } from "vitest";
import enUS from "../src/i18n/locales/en-US.js";
import jaJP from "../src/i18n/locales/ja-JP.js";
import koKR from "../src/i18n/locales/ko-KR.js";
import ruRU from "../src/i18n/locales/ru-RU.js";
import zhCN from "../src/i18n/locales/zh-CN.js";

// MCP 状态点提示与“上次检测”文案属于同一组新增 key；raw locale 缺 key 时运行时
// 会回退 en-US，界面不会露 key，但非英文语言会退回英文。这里锁住本次补齐的 key，
// 避免后续再引入只存在于 en/zh 的状态文案。
const REQUIRED_MCP_STATUS_KEYS = [
  "settings.mcp.status.disabledReason",
  "settings.mcp.status.notCheckedReason",
  "settings.mcp.status.probeReleasedReason",
  "settings.mcp.status.lastChecked",
  "settings.mcp.status.lastCheckedReleased",
] as const;

const TIME_KEYS = new Set<string>([
  "settings.mcp.status.probeReleasedReason",
  "settings.mcp.status.lastChecked",
  "settings.mcp.status.lastCheckedReleased",
]);

const LOCALES = [
  ["en-US", enUS],
  ["zh-CN", zhCN],
  ["ja-JP", jaJP],
  ["ko-KR", koKR],
  ["ru-RU", ruRU],
] as const;

describe("MCP 状态文案 locale parity", () => {
  it.each(LOCALES)("%s 包含全部新增 MCP status key", (locale, messages) => {
    for (const key of REQUIRED_MCP_STATUS_KEYS) {
      const value = messages[key];
      expect(value, `${locale} missing ${key}`).toBeTypeOf("string");
      expect(value?.trim(), `${locale} empty ${key}`).not.toBe("");
    }
  });

  it.each(LOCALES)("%s 的 time 文案保留 {time} 占位符", (locale, messages) => {
    for (const key of REQUIRED_MCP_STATUS_KEYS) {
      if (!TIME_KEYS.has(key)) continue;
      expect(messages[key], `${locale} ${key} must keep {time}`).toContain("{time}");
    }
  });
});
