import type { DesktopWriteResult, OpennoteBridge } from "../desktop/bridge";
import { notify } from "../lib/toast";
import { assertSafeRelative, baseName, isAppleDouble } from "./paths";
import type { FileSystemBackend } from "./types";

/**
 * Electron 给 `ipcRenderer.invoke` 的报错加了前缀（`Error invoking remote method '…': Error: `），
 * 去掉它，让错误和别的后端一样以「找不到：<path>」这类原话开头（调用方靠它区分「不存在」和「读不出来」）。
 */
async function viaIpc<T>(call: Promise<T>): Promise<T> {
  try {
    return await call;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(message.replace(/^Error invoking remote method '[^']*': (?:Error: )?/, ""), { cause: error });
  }
}

/** 存好了但权限没保住：说一声。之后这个文件就是新的权限，再保存不会又提示。 */
async function write(relPath: string, call: Promise<DesktopWriteResult>): Promise<void> {
  const { samePermissions } = await viaIpc(call);
  if (!samePermissions) notify(`已保存，但没能保持原来的文件权限：${baseName(relPath)}`, { kind: "danger", duration: 6000 });
}

/**
 * Desktop backend: the renderer talks to Node's `fs` through the Electron
 * preload bridge, so a workspace is a real folder on the user's disk.
 */
export function createNodeBackend(rootPath: string, bridge: OpennoteBridge): FileSystemBackend {
  const safe = (relPath: string): string => assertSafeRelative(relPath);

  return {
    kind: "node",
    label: "本机磁盘",
    canWrite: true,

    list: async (relPath) => (await viaIpc(bridge.fs.list(rootPath, safe(relPath)))).filter((entry) => !isAppleDouble(entry.name)),
    readText: (relPath) => viaIpc(bridge.fs.readText(rootPath, safe(relPath))),
    readBytes: (relPath) => viaIpc(bridge.fs.readBytes(rootPath, safe(relPath))),
    writeText: (relPath, text) => write(relPath, bridge.fs.writeText(rootPath, safe(relPath), text)),
    writeBytes: async (relPath, data) => {
      const bytes = data instanceof Blob ? new Uint8Array(await data.arrayBuffer()) : data;
      await write(relPath, bridge.fs.writeBytes(rootPath, safe(relPath), bytes));
    },
    mkdir: (relPath) => viaIpc(bridge.fs.mkdir(rootPath, safe(relPath))),
    remove: (relPath, options) => viaIpc(bridge.fs.remove(rootPath, safe(relPath), options)),
    move: (from, to) => viaIpc(bridge.fs.move(rootPath, safe(from), safe(to))),
    exists: (relPath) => viaIpc(bridge.fs.exists(rootPath, safe(relPath))),
    stat: (relPath) => viaIpc(bridge.fs.stat(rootPath, safe(relPath))),
  };
}
