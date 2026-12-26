/**
 * 按路径排队，以及 `withPathExclusive`：「先核对、再写」必须是一步。
 */
import { describe, expect, it } from "vitest";
import { MockBackend } from "../data/libraryTestHarness";
import { PathQueue } from "./pathQueue";
import { observeWrites, withPathExclusive } from "./writeObserver";

function gate(): { wait: Promise<void>; open: () => void } {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => { open = resolve; });
  return { wait, open };
}

const flush = async (): Promise<void> => {
  for (let index = 0; index < 20; index += 1) await Promise.resolve();
};

describe("PathQueue", () => {
  it.each([
    ["同一条路径", ["a.md"], ["a.md"]],
    ["只差大小写（macOS / Windows 上是同一个文件）", ["A.md"], ["a.md"]],
    ["上级目录", ["笔记"], ["笔记/a.md"]],
    ["移动的目标", ["x.md", "a.md"], ["a.md"]],
  ])("%s ⇒ 后来的等前面做完", async (_name, first, second) => {
    const queue = new PathQueue();
    const hold = gate();
    const order: string[] = [];
    const one = queue.run(first, async () => { await hold.wait; order.push("先"); });
    const two = queue.run(second, async () => { order.push("后"); });
    await flush();
    expect(order).toEqual([]);
    hold.open();
    await Promise.all([one, two]);
    expect(order).toEqual(["先", "后"]);
  });

  it("不相干的路径照常并行（名字只是前缀相同不算上级目录）", async () => {
    const queue = new PathQueue();
    const hold = gate();
    const one = queue.run(["笔记"], () => hold.wait);
    await expect(queue.run(["笔记本.md"], async () => "做完了")).resolves.toBe("做完了");
    hold.open();
    await one;
  });

  it("前一个失败不挡后一个，错误只给它自己的调用方", async () => {
    const queue = new PathQueue();
    const one = queue.run(["a.md"], async () => { throw new Error("磁盘满了"); });
    const two = queue.run(["a.md"], async () => "写好了");
    await expect(one).rejects.toThrow("磁盘满了");
    await expect(two).resolves.toBe("写好了");
  });
});

describe("withPathExclusive", () => {
  it("占住期间，外面的写入 / 删除 / 移动都排在后面", async () => {
    const disk = new MockBackend();
    disk.seed("a.md", "旧");
    const backend = observeWrites(disk);
    const hold = gate();
    const checked = withPathExclusive(backend, ["a.md"], async (files) => {
      const before = await files.readText("a.md");
      await hold.wait;
      expect(await files.readText("a.md")).toBe(before);
      await files.writeText("a.md", "核对后写的");
    });
    const later = backend.writeText("a.md", "用户的保存").then(() => backend.move("a.md", "b.md"));
    await flush();
    expect(disk.text("a.md")).toBe("旧");
    hold.open();
    await Promise.all([checked, later]);
    expect(disk.calls).toEqual(["write:a.md", "write:a.md", "move:a.md->b.md"]);
    expect(disk.text("b.md")).toBe("用户的保存");
  });
});
