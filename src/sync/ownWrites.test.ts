import { describe, expect, it } from "vitest";
import { trackOwnWrites } from "./ownWrites";
import { SyncProviderError } from "./provider-types";
import { createMemoryProvider } from "./providers/memory";

const bytes = new Uint8Array([1]);

/** 远端 + 本机的 provider + 一次「问变更」拿到的检查点。 */
async function setup() {
  const remote = createMemoryProvider();
  remote.seed("f:old", "0", bytes);
  const tracked = trackOwnWrites(remote);
  const saved = (await tracked.provider.changes({ since: null })).cursor!;
  return { remote, tracked, saved, covers: (cursor = remote.currentCursor()) => tracked.covers(saved, cursor) };
}

describe("trackOwnWrites", () => {
  it("检查点之后全是自己写的（新建、覆盖同一条、删除）⇒ 认得出", async () => {
    const { tracked, covers } = await setup();
    await tracked.provider.put({ did: "f:a", bytes, hash: "1", baseHash: null });
    await tracked.provider.put({ did: "f:a", bytes, hash: "2", baseHash: "1" });
    await tracked.provider.delete({ did: "f:a", baseHash: "2" });
    expect(covers()).toBe(true);
  });

  it.each(["之前", "之间", "之后"])("别人的一次写入夹在自己的写入%s ⇒ 必须同步", async (when) => {
    const { remote, tracked, covers } = await setup();
    if (when === "之前") remote.seed("f:other", "9", bytes);
    await tracked.provider.put({ did: "f:a", bytes, hash: "1", baseHash: null });
    if (when === "之间") remote.seed("f:other", "9", bytes);
    await tracked.provider.put({ did: "f:b", bytes, hash: "1", baseHash: null });
    if (when === "之后") remote.seed("f:other", "9", bytes);
    expect(covers()).toBe(false);
  });

  it("推到一半的事件先不管；夹着别人的改动时，最后那个事件认得出来", async () => {
    const { remote, tracked, covers } = await setup();
    remote.seed("f:other", "9", bytes);
    const halfway = remote.currentCursor();
    await tracked.provider.put({ did: "f:a", bytes, hash: "1", baseHash: null });
    expect(covers(halfway)).toBe(true);
    expect(covers()).toBe(false);
  });

  it("撞冲突、早就没了的删除都没有写进去，不计数", async () => {
    const { remote, tracked, covers } = await setup();
    await tracked.provider.put({ did: "f:old", bytes, hash: "1", baseHash: "不对" });
    await tracked.provider.delete({ did: "f:none", baseHash: null });
    remote.seed("f:other", "9", bytes);
    expect(covers()).toBe(false);
  });

  it("批量写：写成几条算几次，冲突和被拒的不算", async () => {
    const remote = createMemoryProvider();
    remote.seed("f:old", "0", bytes);
    const tracked = trackOwnWrites({
      ...remote,
      putMany: async (inputs) => Promise.all(inputs.map(async (input) => (input.did === "f:bad" ? { error: new SyncProviderError("rejected", "不行", 400) } : remote.put(input)))),
    });
    const saved = (await tracked.provider.changes({ since: null })).cursor!;
    const put = (did: string) => ({ did, bytes, hash: "1", baseHash: null });
    await tracked.provider.putMany!([put("f:a"), put("f:bad"), put("f:old"), put("f:b")]);
    expect(tracked.covers(saved, remote.currentCursor())).toBe(true);
    remote.seed("f:other", "9", bytes);
    expect(tracked.covers(saved, remote.currentCursor())).toBe(false);
    expect(trackOwnWrites(remote).provider.putMany).toBeUndefined();
  });

  it("取游标时正好有写入在途 ⇒ 说不清算在哪边，不认", async () => {
    const { remote, tracked } = await setup();
    const writing = tracked.provider.put({ did: "f:a", bytes, hash: "1", baseHash: null });
    const saved = (await tracked.provider.changes({ since: null })).cursor!;
    await writing;
    await tracked.provider.put({ did: "f:b", bytes, hash: "1", baseHash: null });
    expect(tracked.covers(saved, remote.currentCursor())).toBe(false);
  });

  it("存着的检查点不是这个会话最近取到的那个、或远端反而更早（库被还原）⇒ 不认", async () => {
    const { tracked, covers } = await setup();
    await tracked.provider.put({ did: "f:a", bytes, hash: "1", baseHash: null });
    expect(tracked.covers("0", "1")).toBe(false);
    expect(covers("0")).toBe(false);
  });

  it("provider 算不出隔了几次写入 ⇒ 只认完全相同的游标", async () => {
    const remote = createMemoryProvider();
    const tracked = trackOwnWrites({ ...remote, writesBetween: undefined });
    const saved = (await tracked.provider.changes({ since: null })).cursor!;
    await tracked.provider.put({ did: "f:a", bytes, hash: "1", baseHash: null });
    expect(tracked.covers(saved, saved)).toBe(true);
    expect(tracked.covers(saved, remote.currentCursor())).toBe(false);
  });

  it("behind：只有明确更早才算；算不出来、相同、更新都不算", async () => {
    const { tracked } = await setup();
    expect(tracked.behind("10", "9")).toBe(true);
    expect(tracked.behind("10", "10")).toBe(false);
    expect(tracked.behind("10", "11")).toBe(false);
    const blind = trackOwnWrites({ ...createMemoryProvider(), writesBetween: () => null });
    expect(blind.behind("10", "9")).toBe(false);
  });
});
