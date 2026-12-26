/** `PUT /v1/files`：一次写多条，逐条回结果。经 `createApp` 走完整装配（含请求体上限）。 */
import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { idForPath } from "../../../shared/paths";
import type { FilesWriteRequest, FilesWriteResponse } from "../../../shared/contract";
import { createApp } from "../app";
import { loadConfig } from "../config";
import { FakeCouch, couchClient } from "../couch/fakeCouch.test-helper";
import { openDatabase } from "../db";
import { AccountStore } from "../auth/accounts";
import { NotebookStore } from "../notebooks";

const hashOf = (text: string): string => createHash("sha256").update(text).digest("hex");

async function makeWorld(env: Record<string, string> = {}) {
  const db = openDatabase({ path: ":memory:" });
  const fake = new FakeCouch();
  const couch = couchClient(fake);
  const config = loadConfig({
    EXTERNAL_BASE_URL: "http://127.0.0.1:0", COUCH_URL: "http://couchdb:5984", COUCH_USER: "s", COUCH_PASSWORD: "x",
    COUCH_ADMIN_USER: "a", COUCH_ADMIN_PASSWORD: "x", LOG_LEVEL: "error", ...env,
  });
  const { app } = createApp({ config, db, couch, couchAdmin: couch });
  const accounts = new AccountStore(db);
  const notebooks = new NotebookStore(db);
  await accounts.create({ email: "a@example.test", password: "test-pass-123" });
  const login = await app.request("http://localhost/v1/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "a@example.test", password: "test-pass-123", device: { deviceId: "1".repeat(32), name: "d", platform: "web" } }),
  });
  const { token, accountId } = (await login.json()) as { token: string; accountId: string };
  const owner = accountId ?? accounts.list()[0]!.id;
  const notebook = (cryptoMode: "none" | "user-key" = "none"): string => {
    const row = notebooks.create({ ownerId: owner, name: `nb-${cryptoMode}`, cryptoMode });
    fake.databases.set(row.db_name, new Map());
    return row.id;
  };
  const write = async (nb: string, files: FilesWriteRequest["files"]): Promise<{ status: number; body: FilesWriteResponse & { code?: string } }> => {
    const response = await app.request(`http://localhost/v1/files?nb=${nb}`, {
      method: "PUT",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ files }),
    });
    return { status: response.status, body: (await response.json()) as FilesWriteResponse & { code?: string } };
  };
  const read = async (nb: string, path: string): Promise<string> =>
    (await app.request(`http://localhost/v1/file?nb=${nb}&did=${encodeURIComponent(idForPath(path))}`, { headers: { authorization: `Bearer ${token}` } })).text();
  return { notebook, write, read, notebooks, owner, fake };
}

const item = (path: string, text: string, baseHash: string | null = null): FilesWriteRequest["files"][number] => ({
  did: idForPath(path), path, hash: hashOf(text), baseHash, data: Buffer.from(text).toString("base64"),
});

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

describe("PUT /v1/files", () => {
  it("50 条一次写完，结果顺序与请求一致，正文读得回来", async () => {
    const world = await makeWorld();
    const nb = world.notebook();
    const files = Array.from({ length: 50 }, (_, index) => item(`n${index}.md`, `# ${index}`));
    const { status, body } = await world.write(nb, files);
    expect(status).toBe(200);
    expect(body.results.map((result) => [result.did, result.status, result.hash])).toEqual(files.map((file) => [file.did, 201, file.hash]));
    expect(await world.read(nb, "n49.md")).toBe("# 49");
  });

  it("一批里有冲突、不合法、超过单条上限的：各自说明，其余照常写成", async () => {
    const world = await makeWorld({ MAX_FILE_BYTES: "1000" });
    const nb = world.notebook();
    await world.write(nb, [item("a.md", "别人的")]);
    const { status, body } = await world.write(nb, [
      item("ok1.md", "1"),
      item("a.md", "我的", hashOf("旧的")),
      { ...item("坏:名.md", "x") },
      item("big.md", "x".repeat(1001)),
      { ...item("假.md", "真"), hash: hashOf("别的") },
      item("ok2.md", "2"),
    ]);
    expect(status).toBe(200);
    expect(body.results.map((result) => result.status)).toEqual([201, 409, 400, 413, 400, 201]);
    expect(body.results[1]!.current?.hash).toBe(hashOf("别人的"));
    expect(body.results[3]!.code).toBe("too-large");
    expect(await world.read(nb, "a.md")).toBe("别人的");
    expect(await world.read(nb, "ok2.md")).toBe("2");
  });

  it("配额只够一部分：放得下的写成，放不下的回 413 quota", async () => {
    const world = await makeWorld({ DEFAULT_ACCOUNT_QUOTA_BYTES: "250", FILES_BATCH_CONCURRENCY: "1" });
    const nb = world.notebook();
    const { body } = await world.write(nb, [item("a.md", "a".repeat(100)), item("b.md", "b".repeat(100)), item("c.md", "c".repeat(100))]);
    expect(body.results.map((result) => [result.status, result.code])).toEqual([[201, undefined], [201, undefined], [413, "quota"]]);
    expect(world.notebooks.reservedBytesOf(world.owner)).toBe(0);
  });

  it("整批超过字节上限：413，一条都没写", async () => {
    const world = await makeWorld({ FILES_BATCH_MAX_BYTES: "150" });
    const nb = world.notebook();
    const { status, body } = await world.write(nb, [item("a.md", "a".repeat(60)), item("b.md", "b".repeat(60)), item("c.md", "c".repeat(60))]);
    expect([status, body.code]).toEqual([413, "too-large"]);
    expect(await world.read(nb, "a.md")).toContain("not-found");
  });

  it("超过 50 条、空批：400", async () => {
    const world = await makeWorld();
    const nb = world.notebook();
    expect((await world.write(nb, [])).status).toBe(400);
    expect((await world.write(nb, Array.from({ length: 51 }, (_, index) => item(`n${index}.md`, "x")))).status).toBe(400);
  });

  it("加密笔记本：只记 ehash，不收也不写明文路径", async () => {
    const world = await makeWorld();
    const nb = world.notebook("user-key");
    const { body } = await world.write(nb, [{ did: `h:${"a".repeat(43)}`, path: "泄露.md", hash: "b".repeat(64), baseHash: null, data: Buffer.from("密文").toString("base64") }]);
    expect(body.results[0]).toMatchObject({ status: 201, hash: "b".repeat(64) });
    expect(JSON.stringify([...world.fake.databases.values()].flatMap((docs) => [...docs.values()]))).not.toContain("泄露");
  });
});
