/**
 * 同步在本机删笔记 = 移进回收站（`data/trash.ts`）：历史跟着走，改名不算删除，附件照旧直接删。
 *
 * 两台设备、**真磁盘**、生产用的文件适配层和会话；明文与加密各跑一遍。界面那一半在 `appSync.trash.test.ts`。
 */
import { afterEach, describe, expect, it } from "vitest";
import type { CryptoMode } from "../../shared/contract";
import { TRASH_DIR as TRASH } from "../fs/paths";
import { onWorkspaceWrite } from "../fs/writeLog";
import { createMemoryProvider, type MemoryProvider } from "./providers/memory";
import { resolveConflictWithLocal, resolveConflictWithRemote } from "./resolution";
import { device, removeDisks, type Device } from "./trashDevice.test-helper";

const offs: (() => void)[] = [];
afterEach(async () => {
  for (const off of offs.splice(0)) off();
  await removeDisks();
});

describe.each<CryptoMode>(["none", "user-key"])("同步删掉的笔记进回收站（%s）", (mode) => {
  /** 两台已经一致的设备；A 是动手的那台，B 是跟着变的那台。 */
  async function pair(files: Record<string, string>): Promise<{ provider: MemoryProvider; a: Device; b: Device }> {
    const provider = createMemoryProvider({ cryptoMode: mode });
    const a = await device(provider, mode);
    const b = await device(provider, mode);
    for (const [path, text] of Object.entries(files)) await a.write(path, text);
    await a.sync();
    await b.sync();
    expect(await b.files()).toEqual(Object.keys(files).sort());
    return { provider, a, b };
  }

  it("远端删了 ⇒ 移进回收站，历史跟着走；不触发写入通知、不推上去", async () => {
    const { provider, a, b } = await pair({ "日记/今天.md": "正文", "留着.md": "x" });
    await b.seedHistory("日记/今天.md", "旧稿");
    await a.remove("日记/今天.md");
    await a.sync();

    const writes: string[] = [];
    offs.push(onWorkspaceWrite((write) => writes.push(...write.paths)));
    const result = await b.sync();
    expect(result.deletedPaths).toEqual(["日记/今天.md"]);
    expect(result.appliedPaths).toEqual(["日记/今天.md", `${TRASH}/日记/今天.md`]);
    expect(writes).toEqual([]);

    expect(await b.files()).toEqual(["留着.md"]);
    expect(await b.trash()).toEqual({ "日记/今天.md": "正文" });
    expect(await b.history(`${TRASH}/日记/今天.md`)).toEqual(["旧稿"]);
    expect(await b.history("日记")).toEqual([]);

    const remote = provider.snapshot();
    expect(await b.sync()).toMatchObject({ pushed: 0, pulled: 0, deleted: 0, remoteDeleted: 0, appliedPaths: [] });
    expect(await b.session.hasLocalChanges()).toBe(false);
    expect(provider.snapshot()).toEqual(remote);
  });

  it("画布和 HTML 页面也进；图片、其他文件、附件目录里的网页照旧直接删", async () => {
    const files = {
      "图.canvas": "{}",
      "页.html": "<p>x</p>",
      "图片.png": "png",
      "脚本.py": "py",
      "笔记.assets/附件.html": "<p>附件</p>",
      "笔记.assets/说明.md": "附件",
    };
    const { a, b } = await pair(files);
    for (const path of Object.keys(files)) await a.remove(path);
    await a.sync();
    expect((await b.sync()).deleted).toBe(6);
    expect(await b.files()).toEqual([]);
    expect(await b.trash()).toEqual({ "图.canvas": "{}", "页.html": "<p>x</p>" });
  });

  it("指向共享附件目录的引用按回收站的位置改写，和手动删除一样", async () => {
    const { a, b } = await pair({ "日记/今天.md": "![x](../.assets/x.png)", ".assets/x.png": "png" });
    await a.remove("日记/今天.md");
    await a.sync();
    await b.sync();
    expect(await b.trash()).toEqual({ "日记/今天.md": "![x](../../../.assets/x.png)" });
    expect(await b.files()).toEqual([".assets/x.png"]);
  });

  it("改名、移动、文件夹改名都不算删除：回收站是空的，旧名的历史不动", async () => {
    const { a, b } = await pair({ "旧.md": "一", "移.md": "二", "夹/甲.md": "三", "夹/乙.md": "四" });
    await b.seedHistory("旧.md", "旧稿");
    await a.rename("旧.md", "新.md");
    await a.rename("移.md", "目录/移.md");
    await a.rename("夹", "新夹");
    await a.sync();
    await b.sync();
    expect(await b.files()).toEqual(await a.files());
    expect(await b.files()).toEqual(["新.md", "新夹/乙.md", "新夹/甲.md", "目录/移.md"]);
    expect(await b.trash()).toEqual({});
    expect(await b.history("旧.md")).toEqual(["旧稿"]);
  });

  it("改名分两轮才到（先看到新名，下一轮才看到旧名没了）⇒ 照样不算删除", async () => {
    const { a, b } = await pair({ "旧.md": "一" });
    await a.write("新.md", "一");
    await a.sync();
    await b.sync();
    await a.remove("旧.md");
    await a.sync();
    await b.sync();
    expect(await b.files()).toEqual(["新.md"]);
    expect(await b.trash()).toEqual({});
  });

  it("只改大小写（文件名、文件夹名）⇒ 不算删除", async () => {
    const { a, b } = await pair({ "readme.md": "一", "docs/a.md": "二" });
    await a.rename("readme.md", "tmp.md");
    await a.rename("tmp.md", "README.md");
    await a.rename("docs", "tmp");
    await a.rename("tmp", "Docs");
    await a.sync();
    await b.sync();
    expect(await b.files()).toEqual(["Docs/a.md", "README.md"]);
    expect(await b.trash()).toEqual({});
  });

  it("改名同时又改了内容：认不出来，旧的那篇进回收站", async () => {
    const { a, b } = await pair({ "旧.md": "一" });
    await a.remove("旧.md");
    await a.write("新.md", "一，又改了");
    await a.sync();
    await b.sync();
    expect(await b.files()).toEqual(["新.md"]);
    expect(await b.trash()).toEqual({ "旧.md": "一" });
  });

  it("扫描之后用户又改过 ⇒ 不移走，列为冲突", async () => {
    const { a, b } = await pair({ "a.md": "原文" });
    await a.remove("a.md");
    await a.sync();
    const removeLocal = b.session.deps.removeLocal;
    b.session.deps.removeLocal = async (...args) => {
      await b.write("a.md", "用户刚写的");
      return removeLocal(...args);
    };
    const result = await b.sync();
    expect(result.conflicts).toMatchObject([{ path: "a.md", kind: "deleted-remotely-modified-locally" }]);
    expect(await b.read("a.md")).toBe("用户刚写的");
    expect(await b.trash()).toEqual({});
  });

  it("核对和移动在同一个排队步骤里：移动途中的保存排在后面，不会跟着进回收站", async () => {
    const { a, b } = await pair({ "a.md": "原文" });
    await a.remove("a.md");
    await a.sync();
    let saved: Promise<void> | null = null;
    const removeLocal = b.session.deps.removeLocal;
    b.session.deps.removeLocal = (...args) => {
      const removing = removeLocal(...args);
      saved = b.disk.writeText("a.md", "紧接着的保存");
      return removing;
    };
    await b.sync();
    await saved;
    expect(await b.trash()).toEqual({ "a.md": "原文" });
    expect(await b.read("a.md")).toBe("紧接着的保存");
  });

  it("移不动 ⇒ 报这一篇失败、原样留在本机，其余照常；好了之后下一轮再移", async () => {
    const { a, b } = await pair({ "a.md": "一", "b.md": "二" });
    await b.write(TRASH, "占着位置的文件");
    await a.remove("a.md");
    await a.remove("b.md");
    await a.sync();
    const failed = await b.sync();
    expect(failed.failures?.map((item) => [item.path, item.stage]).sort()).toEqual([["a.md", "delete-local"], ["b.md", "delete-local"]]);
    expect(await b.files()).toEqual(["a.md", "b.md"]);
    expect(failed.checkpoint).toBeNull();

    await b.remove(TRASH);
    expect((await b.sync()).failures).toEqual([]);
    expect(await b.files()).toEqual([]);
    expect(await b.trash()).toEqual({ "a.md": "一", "b.md": "二" });
  });

  it("同名反复删 ⇒ 各留各的，历史也不混", async () => {
    const { a, b } = await pair({ "a.md": "第一次" });
    for (const [index, text] of ["第一次", "第二次", "第三次"].entries()) {
      if (index > 0) {
        await a.write("a.md", text);
        await a.sync();
        await b.sync();
      }
      await b.seedHistory("a.md", `${text}的旧稿`);
      await a.remove("a.md");
      await a.sync();
      await b.sync();
    }
    expect(await b.trash()).toEqual({ "a.md": "第一次", "a 2.md": "第二次", "a 3.md": "第三次" });
    expect(await b.history(`${TRASH}/a.md`)).toEqual(["第一次的旧稿"]);
    expect(await b.history(`${TRASH}/a 3.md`)).toEqual(["第三次的旧稿"]);
  });

  it("从回收站拿回来 ⇒ 当新笔记推上去，之后不会又被删掉", async () => {
    const { a, b } = await pair({ "a.md": "正文" });
    await a.remove("a.md");
    await a.sync();
    await b.sync();
    await b.rename(`${TRASH}/a.md`, "a.md");
    expect((await b.sync()).pushed).toBe(1);
    expect((await b.sync()).appliedPaths).toEqual([]);
    expect(await b.files()).toEqual(["a.md"]);
    await a.sync();
    expect(await a.read("a.md")).toBe("正文");
  });

  /** 「远端已删 · 本地改过」/「本地已删 · 远端改过」。 */
  async function deletedConflict(where: "remote" | "local"): Promise<{ provider: MemoryProvider; a: Device; b: Device }> {
    const devices = await pair({ "夹/x.md": "base", "图.png": "base" });
    const { a, b } = devices;
    await b.seedHistory("夹/x.md", "旧稿");
    const [deleting, editing] = where === "remote" ? [a, b] : [b, a];
    for (const path of ["夹/x.md", "图.png"]) {
      await deleting.remove(path);
      await editing.write(path, "改过");
    }
    await a.sync();
    expect((await b.sync()).conflicts).toHaveLength(2);
    return devices;
  }

  it("「远端已删 · 本地改过」选「用远端」⇒ 本机那一版进回收站；图片只进历史", async () => {
    const { b } = await deletedConflict("remote");
    expect(await resolveConflictWithRemote(b.session, "夹/x.md")).toEqual({ path: "夹/x.md", ok: true, trashPath: `${TRASH}/夹/x.md` });
    expect(await resolveConflictWithRemote(b.session, "图.png")).toEqual({ path: "图.png", ok: true });
    expect(await b.files()).toEqual([]);
    expect(await b.trash()).toEqual({ "夹/x.md": "改过" });
    expect(await b.history(`${TRASH}/夹/x.md`)).toEqual(["旧稿", "改过"]);
    expect(await b.history("图.png")).toEqual(["改过"]);
    expect(await b.sync()).toMatchObject({ pushed: 0, pulled: 0, deleted: 0, remoteDeleted: 0, conflicts: [] });
  });

  it("「用远端」移不动 ⇒ 不裁决，本机那篇还在，冲突还挂着", async () => {
    const { b } = await deletedConflict("remote");
    await b.write(TRASH, "占着位置的文件");
    await expect(resolveConflictWithRemote(b.session, "夹/x.md")).rejects.toThrow();
    expect(await b.read("夹/x.md")).toBe("改过");
    expect(b.ledger.files["夹/x.md"]?.pendingConflict).toBeDefined();
  });

  it("「本地已删 · 远端改过」选「用我的」⇒ 远端那一版进回收站，原来的历史也跟过去；图片只进历史", async () => {
    const { a, b } = await deletedConflict("local");
    expect(await resolveConflictWithLocal(b.session, "夹/x.md")).toEqual({ path: "夹/x.md", ok: true, trashPath: `${TRASH}/夹/x.md` });
    expect(await resolveConflictWithLocal(b.session, "图.png")).toEqual({ path: "图.png", ok: true });
    expect(await b.trash()).toEqual({ "夹/x.md": "改过" });
    expect(await b.history(`${TRASH}/夹/x.md`)).toEqual(["旧稿", "改过"]);
    expect(await b.history("图.png")).toEqual(["改过"]);
    expect(await b.sync()).toMatchObject({ pushed: 0, pulled: 0, deleted: 0, remoteDeleted: 0, conflicts: [] });
    // 另一台照普通删除走：它改过的那一版进它自己的回收站。
    await a.sync();
    expect(await a.files()).toEqual([]);
    expect(await a.trash()).toEqual({ "夹/x.md": "改过" });
  });

  it("「用我的」而回收站里已经有这一篇（在应用里删的）⇒ 不再放一篇，远端那一版进它的历史", async () => {
    const { b } = await deletedConflict("local");
    await b.write(`${TRASH}/夹/x.md`, "base");
    expect((await resolveConflictWithLocal(b.session, "夹/x.md")).ok).toBe(true);
    expect(await b.trash()).toEqual({ "夹/x.md": "base" });
    expect(await b.history(`${TRASH}/夹/x.md`)).toEqual(["旧稿", "改过"]);
  });

  it("「用我的」放不进回收站 ⇒ 不裁决，远端那一版还在", async () => {
    const { b } = await deletedConflict("local");
    await b.write(TRASH, "占着位置的文件");
    await expect(resolveConflictWithLocal(b.session, "夹/x.md")).rejects.toThrow("没有裁决");
    expect(await b.session.provider.read(b.session.deps.didOf("夹/x.md"))).not.toBeNull();
    expect(b.ledger.files["夹/x.md"]?.pendingConflict).toBeDefined();
  });

  it("「用我的」删远端之前远端又变了 ⇒ 回收站里是最后那一版，仍然只有一篇", async () => {
    const { a, b } = await deletedConflict("local");
    const place = b.session.deps.trashDiscarded!;
    let raced = false;
    b.session.deps.trashDiscarded = async (...args) => {
      const placed = await place(...args);
      if (!raced) {
        raced = true;
        await a.write("夹/x.md", "又改了");
        await a.sync();
      }
      return placed;
    };
    expect((await resolveConflictWithLocal(b.session, "夹/x.md")).ok).toBe(true);
    expect(await b.trash()).toEqual({ "夹/x.md": "又改了" });
    expect(await b.history(`${TRASH}/夹/x.md`)).toEqual(["旧稿", "改过", "又改了"]);
  });
});
