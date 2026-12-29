/**
 * 浏览器后端写文件时用的临时文件：起名、登记「正在写」、认出没人要的。
 *
 * 页面在写的途中被关掉或重新加载，临时文件就留在笔记本里。下次打开笔记本时清掉它们，
 * 但不能碰用户自己的文件，也不能碰另一个标签页正在写的，所以：
 *
 * - 写的人从建出临时文件之前到它消失为止，一直占着以文件名命名的 Web Lock。页面没了，浏览器自己放锁。
 * - 占着锁写的和没占锁写的，名字不一样，看名字就知道「没人占锁」能不能说明「没人在写」。
 */
import { isDomError } from "./io";
import type { BackendKind } from "./types";

/**
 * 临时文件名的标记。以 `.` 开头是故意的：万一在覆盖目标前进程被杀，残骸会被
 * `isHiddenPath` 当成隐藏文件，不会作为一篇「笔记」出现在笔记本里。
 */
const TEMP_MARK = ".opennote-";

/** 占着锁写的：12 位十六进制加一个 `4`（UUID v4 的前 13 位）。 */
const LOCKED_NAME = /^\..+\.opennote-[0-9a-f]{12}4\.tmp$/;
/**
 * 没占锁写的：8 位字母数字，0.17.3 及更早版本的都是这种。至少有一位数字才认，
 * 免得把 `.草稿.opennote-notebook.tmp` 这种人起的名字也算进来；旧版本的随机名约 7% 碰巧全是字母，那些就留着。
 */
const UNLOCKED_NAME = /^\..+\.opennote-(?=[a-z]*\d)[a-z0-9]{8}\.tmp$/;

/** 锁说明不了问题时（旧版本的标签页、另一个浏览器在写同一个本机文件夹），最后一次改动过了这么久才算没人要。 */
const ABANDONED_AFTER_MS = 10 * 60 * 1000;

function lockManager(): LockManager | undefined {
  return globalThis.navigator?.locks;
}

const lockName = (tempName: string): string => `opennote:temp:${tempName}`;

export interface TempClaim {
  name: string;
  /** 临时文件已经改名或删掉之后调用。 */
  release(): void;
}

/** 给 `name` 起一个临时文件名，并登记为「正在写」。 */
export async function claimTempName(name: string): Promise<TempClaim> {
  const id = crypto.randomUUID().replaceAll("-", "");
  const locked = `.${name}${TEMP_MARK}${id.slice(0, 13)}.tmp`;
  const unlocked: TempClaim = { name: `.${name}${TEMP_MARK}${id.slice(0, 8)}.tmp`, release: () => undefined };
  const locks = lockManager();
  if (!locks) return unlocked;
  return new Promise<TempClaim>((resolve) => {
    locks
      // 回调返回的 Promise 不结束，锁就不放
      .request(lockName(locked), { mode: "exclusive" }, () => new Promise<void>((release) => resolve({ name: locked, release })))
      .catch((error: unknown) => {
        // 锁本身出错（例如页面正在关闭）不能挡住保存
        console.warn("[opennote] 没登记上正在写的临时文件，直接保存", name, error);
        resolve(unlocked);
      });
  });
}

export function isTempName(name: string): boolean {
  return LOCKED_NAME.test(name) || UNLOCKED_NAME.test(name);
}

/** 没人在写这个临时文件就删掉它。`handle` 是 `dir` 里名为 `name` 的文件，且 `isTempName(name)`。 */
export async function removeIfAbandoned(
  dir: FileSystemDirectoryHandle,
  name: string,
  handle: FileSystemFileHandle,
  kind: BackendKind,
): Promise<void> {
  const locks = lockManager();
  // 浏览器自己的存储只有这个浏览器能写，锁说了算；本机文件夹还可能被另一个浏览器打开着，它的锁这里看不到。
  const lockDecides = locks !== undefined && kind === "opfs" && LOCKED_NAME.test(name);
  const remove = async (): Promise<void> => {
    try {
      if (!lockDecides && Date.now() - (await handle.getFile()).lastModified < ABANDONED_AFTER_MS) return;
      await dir.removeEntry(name);
    } catch (error) {
      // 列出来之后它被改名或删掉了：写的人写完了，或者另一个标签页也在清理
      if (!isDomError(error, "NotFoundError")) throw error;
    }
  };
  if (!locks) return remove();
  await locks.request(lockName(name), { ifAvailable: true }, (lock) => (lock ? remove() : undefined));
}
