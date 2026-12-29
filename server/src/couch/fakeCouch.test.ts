/**
 * `FakeCouch` 里与同步有关的几条 CouchDB 语义。夹具说错话时，同步的用例会一起跟着错，
 * 所以单独钉住：增量（`_changes?since=`）、`_local/` 不占序号、墓碑读不到。
 */
import { beforeEach, describe, expect, it } from "vitest";
import type { CouchClient } from "./client";
import { FakeCouch, couchClient } from "./fakeCouch.test-helper";

let fake: FakeCouch;
let couch: CouchClient;
beforeEach(async () => {
  fake = new FakeCouch();
  couch = couchClient(fake);
  await couch.createDatabase("nb");
});

const cursorOf = async (): Promise<string> => (await couch.databaseInfo("nb")).updateSeq!;

describe("FakeCouch 的 _changes", () => {
  it("只给 since 之后变过的；同一文档改多次只出现一次，按变更先后排", async () => {
    const first = await couch.putDoc("nb", { _id: "f:a", hash: "1" });
    await couch.putDoc("nb", { _id: "f:b", hash: "1" });
    const since = await cursorOf();
    expect((await couch.changes("nb", { since })).results).toEqual([]);

    await couch.putDoc("nb", { _id: "f:c", hash: "1" });
    await couch.putDoc("nb", { _id: "f:a", hash: "2" }, { baseRev: "rev" in first ? first.rev : null });
    const page = await couch.changes("nb", { since });
    expect(page.results.map((row) => row.id)).toEqual(["f:c", "f:a"]);
    expect(page.last_seq).toBe(await cursorOf());
    expect((await couch.changes("nb", { since: String(page.last_seq) })).results).toEqual([]);
  });

  it("`_local/` 文档不出现，也不推进游标", async () => {
    const since = await cursorOf();
    await couch.putDoc("nb", { _id: "_local/device-x", cursor: "1" });
    expect(await cursorOf()).toBe(since);
    expect((await couch.changes("nb", { since })).results).toEqual([]);
  });

  it("一页装不下 ⇒ pending 是剩下的条数，last_seq 停在这一页最后一条", async () => {
    for (const id of ["f:a", "f:b", "f:c"]) await couch.putDoc("nb", { _id: id });
    const page = await couch.changes("nb", { limit: 2 });
    expect(page.results.map((row) => row.id)).toEqual(["f:a", "f:b"]);
    expect(page.pending).toBe(1);
    const rest = await couch.changes("nb", { since: String(page.last_seq) });
    expect(rest.results.map((row) => row.id)).toEqual(["f:c"]);
    expect(rest.pending).toBe(0);
  });

  it("用例直接塞进 `databases` 的文档也看得见", async () => {
    const since = await cursorOf();
    fake.databases.get("nb")!.set("f:a", { _id: "f:a", _rev: "1-a" });
    expect((await couch.changes("nb", { since })).results.map((row) => row.id)).toEqual(["f:a"]);
  });
});

describe("FakeCouch 的墓碑", () => {
  it("删掉的文档读出来是 404，变更里带 deleted；不带 rev 也能重建", async () => {
    const written = await couch.putDoc("nb", { _id: "f:a", hash: "1" });
    const since = await cursorOf();
    await couch.putDoc("nb", { _id: "f:a", _deleted: true }, { baseRev: "rev" in written ? written.rev : null });

    expect(await couch.getDoc("nb", "f:a")).toBeNull();
    expect((await couch.changes("nb", { since })).results).toMatchObject([{ id: "f:a", deleted: true }]);
    expect(await couch.putDoc("nb", { _id: "f:a", hash: "2" })).toMatchObject({ ok: true });
    expect(await couch.getDoc("nb", "f:a")).toMatchObject({ hash: "2" });
  });
});

describe("FakeCouch 的文档 id", () => {
  it("下划线开头的只收 `_design/`、`_local/`", async () => {
    await expect(couch.putDoc("nb", { _id: "_abc" })).rejects.toThrow();
    expect(fake.databases.get("nb")!.has("_abc")).toBe(false);
    expect(await couch.putDoc("nb", { _id: "_local/abc" })).toMatchObject({ ok: true });
  });
});
