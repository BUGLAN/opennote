import { afterEach, beforeEach, vi } from "vitest";

/**
 * 让编辑器用例里的语法解析不受机器快慢影响。在测试文件顶层调用一次。
 *
 * CodeMirror 建状态、改文档时只给解析 20ms（`Work.Apply`），`ensureSyntaxTree` 默认 50ms，都按墙钟算；
 * 机器忙时预算用完就留下半棵树，装饰少一截，断言随机失败。时钟不走，预算就用不完，
 * 每次都解析到该到的位置（刚打开时只解析前 3000 字符这类**按长度**的限制照旧）。
 */
export function freezeParseClock(): void {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });
}
