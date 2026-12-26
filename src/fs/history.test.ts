/** 同步层往历史里写「放弃的那一份」：不覆盖别的快照、原样按字节、只留最近 60 份、失败就抛。 */
import { describe, expect, it, vi } from "vitest";
import { MockBackend } from "../data/libraryTestHarness";
import { SNAPSHOT_KEEP, saveDiscardedVersion } from "./history";

const bytes = (text: string) => new TextEncoder().encode(text);
const DIR = ".opennote/history/日记/今天.md";

describe("saveDiscardedVersion", () => {
  it("同一毫秒存两份也不互相覆盖，扩展名跟随原文件", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
    const backend = new MockBackend();
    await saveDiscardedVersion(backend, "日记/今天.md", bytes("一"));
    await saveDiscardedVersion(backend, "日记/今天.md", bytes("二"));
    await saveDiscardedVersion(backend, "画布.canvas", bytes("{}"));
    vi.restoreAllMocks();
    expect(backend.paths().filter((path) => path.startsWith(DIR)).map((path) => backend.text(path))).toEqual(["一", "二"]);
    expect(backend.paths().find((path) => path.includes("画布"))).toMatch(/-conflict\.canvas$/);
  });

  it("超过上限时清掉最旧的，刚存的这一份留着", async () => {
    const backend = new MockBackend();
    for (let index = 0; index < SNAPSHOT_KEEP; index += 1) backend.seed(`${DIR}/旧-${String(index).padStart(2, "0")}-auto.md`, "旧");
    await saveDiscardedVersion(backend, "日记/今天.md", bytes("放弃的"));
    const left = backend.paths();
    expect(left).toHaveLength(SNAPSHOT_KEEP);
    expect(left).not.toContain(`${DIR}/旧-00-auto.md`);
    expect(left.map((path) => backend.text(path))).toContain("放弃的");
  });

  it("写不进去就抛", async () => {
    const backend = new MockBackend();
    backend.writeBytes = async () => {
      throw new Error("只读磁盘");
    };
    await expect(saveDiscardedVersion(backend, "a.md", bytes("x"))).rejects.toThrow("只读磁盘");
  });
});
