import { vi } from "vitest";

/**
 * `vi.waitFor` / `vi.waitUntil` 默认只等 1 秒，机器忙时同步、落盘还没做完就报失败；vitest 没有改默认值的配置，只能在这里换。
 * 等到了就立刻往下走，所以放宽不会拖慢用例；比单条用例的时限（`testTimeout`）短，真等不到时报的是断言没满足，不是笼统的超时。
 */
const WAIT_TIMEOUT_MS = 20_000;

const { waitFor, waitUntil } = vi;
const withTimeout = <T extends object>(options: number | T | undefined) =>
  typeof options === "number" ? options : { timeout: WAIT_TIMEOUT_MS, ...options };

vi.waitFor = (callback, options) => waitFor(callback, withTimeout(options));
vi.waitUntil = (callback, options) => waitUntil(callback, withTimeout(options));
