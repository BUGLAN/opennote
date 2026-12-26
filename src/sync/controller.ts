/**
 * 同步的生命周期控制器：把「流」接到「调度器」上。
 *
 * ## 为什么还要一层
 *
 * `session.ts` 管「一次同步怎么跑」，`stream.ts` 管「远端什么时候脏了」。
 * 两者之间还差一件小事：**把后者变成前者的一次触发**，并且管好
 * 「什么时候开、什么时候关、回前台怎么办」。
 *
 * 这件小事单独放一层，是为了让 `App.tsx` 只需要认识**一个**对象 ——
 * 否则 React 组件里会散落着「订阅流、退订流、把信号转给 runner、回前台再拉一次」
 * 这些与界面无关的逻辑，而它们**没有地方能被单独测**。
 *
 * ## 一条刻意的分工
 *
 * - **流只负责说「脏了」**（不带内容、不带顺序）；
 * - **调度器负责合并**（进行中的请求不会并发第二次）；
 * - **控制器不自己判断「这次信号值不值得同步」**：它只把「远端走到这里，本机是不是都有了」
 *   （`coversCursor`）交给调度器，由调度器在真要跑之前问 —— 正在同步时要等这一轮跑完才答得准。
 *   在这里先判一次会变成第二份合并逻辑，而两份迟早不一致。
 */

import type { SyncOnceResult } from "./engine";
import type { SyncRunner, SyncStatus } from "./runner";
import type { SyncStream } from "./stream";

export interface SyncControllerOptions {
  runner: SyncRunner;
  /**
   * 建一条流。两个回调各管一件事：
   * - `onSignal`：远端**确实前进**了 ⇒ 跑一轮同步；
   * - `onUpToDate`：连上后核对**已经是最新** ⇒ 不跑同步，只更新状态（见 `runner.noteUpToDate`）。
   *
   * 返回 `null` = 这个宿主不订阅实时（用户关了实时 / 宿主没有流）。
   */
  openStream: (
    onSignal: (cursor: string | null, live?: boolean) => void,
    onUpToDate: () => void,
  ) => SyncStream | null;
  /**
   * 没有「能比对游标」的流时，启动要不要先同步一轮。默认 `true`。
   *
   * 有那种流时**不需要**它：连上那一刻会自己判断落后没落后（见 `start()`）。
   */
  syncOnStart?: boolean;
  /**
   * 本地有没有还没推上去的改动（只扫本地，不发请求）。
   *
   * 「连上后游标一致」只说明**远端**没动。不给它的话，那条路会把整轮同步跳过 ——
   * 应用关着时改过的文件、上次退出前没来得及推的保存，都会一直停在本机，
   * 直到下一次碰巧有别的触发。给了它，游标一致时先问一句：本地干净才真跳过。
   */
  hasLocalChanges?: () => Promise<boolean>;
  /**
   * 远端走到这个游标为止的改动，本机是不是都有了（自己推上去的也算）。
   * 不给就每个信号都同步一轮。
   */
  coversCursor?: (cursor: string) => boolean;
  /**
   * 这个游标比本机已经拉到的还早。
   *
   * 事件流是分批报的（服务端每 2 秒最多 100 条变更），批量上传之后要滞后好一阵：
   * 后到的 `change` 说的是早就看过的内容，不认出来就会为每一个再跑一轮。
   */
  isPastCursor?: (cursor: string) => boolean;
  /**
   * 流多久还没连上，就退回「启动先同步一轮」。默认 5000ms。
   *
   * 为什么必须有这道兜底：跳过启动同步的**唯一依据**是流会发来 `ready`。
   * 而流可能根本连不上（被代理拦、服务端挂了、旧版 preload 的 `EventSource`
   * 被 CSP 静默拦掉）—— 那时 `ready` 永远不会来，症状是**打开应用什么都不发生**。
   * 宁可白跑一轮，也不能让同步静默地不工作。
   */
  streamOpenTimeoutMs?: number;
  setTimeoutFn?: (fn: () => void, ms: number) => unknown;
  clearTimeoutFn?: (handle: unknown) => void;
  log?: (line: string) => void;
}

export interface SyncController {
  /** 启动：先同步一轮，再订阅实时。重复调用无副作用。 */
  start(): void;
  /** 停止：退订 + 停掉去抖（关工作区 / 登出）。 */
  stop(): void;
  /** 用户手动点「立即同步」。 */
  syncNow(): Promise<SyncOnceResult | null>;
  status(): SyncStatus;
  /** 实时订阅当前是否活着（诊断 / 状态栏用）。 */
  subscribed(): boolean;
}

const DEFAULT_STREAM_OPEN_TIMEOUT_MS = 5000;

export function createSyncController(options: SyncControllerOptions): SyncController {
  const setTimer = options.setTimeoutFn ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearTimer = options.clearTimeoutFn ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));

  let stream: SyncStream | null = null;
  let running = false;
  /** 「流没连上就退回启动同步」的兜底定时器。 */
  let openFallback: unknown = null;

  const clearOpenFallback = (): void => {
    if (openFallback === null) return;
    clearTimer(openFallback);
    openFallback = null;
  };

  return {
    start() {
      if (running) return;
      running = true;
      stream = options.openStream(
        (cursor, live) => {
          // 游标是**不透明的 base64 长串**：整段打进日志只会把界面撑爆，
          // 前 12 个字符足够定位（前面那段是序号）。
          const short = cursor === null ? "未知" : cursor.length > 16 ? `${cursor.slice(0, 12)}…` : cursor;
          options.log?.(`[sync] 收到远端信号（游标 ${short}）`);
          void options.runner.request("signal", () => {
            const needed = cursor === null || !(options.coversCursor?.(cursor) === true || (live === true && options.isPastCursor?.(cursor) === true));
            if (!needed) options.log?.(`[sync] 远端信号（游标 ${short}）是本机自己推的或已经拉过，不再同步`);
            return needed;
          });
        },
        () => {
          const check = options.hasLocalChanges;
          if (!check) {
            options.log?.("[sync] 连上后核对：已是最新，跳过同步");
            options.runner.noteUpToDate();
            return;
          }
          void check()
            .catch(() => true) // 查不清就按「有改动」处理：宁可白跑一轮，不可漏推
            .then((dirty) => {
              if (!running) return;
              if (dirty) {
                options.log?.("[sync] 连上后核对：远端已是最新，但本地有未推送的改动，同步一轮");
                void options.runner.request("startup");
                return;
              }
              options.log?.("[sync] 连上后核对：已是最新，跳过同步");
              options.runner.noteUpToDate();
            });
        },
      );
      /*
       * ★ 「启动先拉一轮」现在**只在流不会比对游标时**才做。
       *
       * 会比对时（`stream.reconcilesCursor()`），连上那一刻服务端会先发 `ready`，
       * 里面带着当前游标；`stream.ts` 拿它和本机记的比一比，落后才发信号。
       * 于是「什么都没变就打开应用」从 2 个请求变成 **0 个**。
       *
       * 不会比对时（宿主没有游标存储 / 没有实时流）**必须**无条件拉：
       * 否则离线期间别人写的东西永远补不上 —— 流只报告「连上之后」的变化。
       */
      const reconciles = stream !== null && stream.reconcilesCursor();
      if (!reconciles) {
        if (options.syncOnStart !== false) void options.runner.request("startup");
        return;
      }
      /*
       * ★ 兜底：流**连不上**时不能干等着。
       *
       * 「跳过启动同步」的依据只有一条 —— 流会发来 `ready` 让我们比游标。
       * 万一它连不上（被代理拦 / 服务端挂了 / 旧版 preload 的 `EventSource`
       * 被 CSP 静默拦掉），`ready` 永远不会来，症状就是**打开应用什么都不发生**，
       * 用户只能手动点同步。所以超时之后一律补一轮 —— 宁可白跑，不可静默不工作。
       */
      openFallback = setTimer(() => {
        openFallback = null;
        if (!running) return;
        /*
         * ★ 判据是「**游标核对完成了吗**」，不是「流 open 了吗」（M3）。
         *
         * 流 open 但 `ready` 没给游标（或 `ready` 根本没来）时，旧判据以为
         * 「已经核对过、不用补」，于是启动同步被整段跳过。核对完成才算数。
         */
        if (stream !== null && stream.cursorChecked()) return;
        options.log?.("[sync] 实时流没连上，退回「启动先同步一轮」");
        void options.runner.request("startup");
      }, options.streamOpenTimeoutMs ?? DEFAULT_STREAM_OPEN_TIMEOUT_MS);
    },

    stop() {
      running = false;
      clearOpenFallback();
      stream?.stop();
      stream = null;
      options.runner.dispose();
    },


    syncNow: () => options.runner.request("manual"),
    status: () => options.runner.status(),
    subscribed: () => stream !== null,
  };
}
