/**
 * 状态栏同步位：**什么时候出现、出现时说什么**。
 *
 * 单独成文件是为了**能被单独测** —— 它是纯函数，但住在 `appSync.ts` 里时
 * 会连带拉起密钥存储、工作区注册表那一整套单例，用例根本 import 不动。
 */

import { ITEM_FAILURE_LABEL } from "./itemFailures";
import { describeSyncStatus } from "./runner";
import type { SyncUiState } from "./appSync";

/** 状态栏同步位的色调（决定那个圆点的颜色）。 */
export type SyncBarTone = "busy" | "warn" | "error";

/** 状态栏同步位要显示的东西。*/
export interface SyncBarInfo {
  tone: SyncBarTone;
  /**
   * 逐字显示的那一小段。**不带「同步 · 」前缀** —— 前缀本身就是噪音。
   *
   * `null` = 不写字，只留图标：
   * - 安静态（一切正常）；
   * - **正在同步** —— 只显示一个旋转的小环。写字会让右侧按钮组变宽、整条底栏重排。
   */
  label: string | null;
  /** 悬浮说明。进度数字只在这里出现（不再画那条横穿的进度线）。 */
  title: string;
}

/**
 * 状态栏那一位要不要出现、出现时说什么。
 *
 * ## ★ 一条规矩：**正常时闭嘴**
 *
 * 以前这里永远返回一句话（「同步 · 已同步」），于是底栏常驻一条
 * 「一切正常」的播报 —— 它永远为真，因此永远没有信息量，只是占位。
 * 现在：**同步正常就返回 `null`，整个渲染位消失**。
 *
 * 只有三种情况值得占用这一条：
 *
 * | 何时 | 说什么 | 为什么值得说 |
 * | --- | --- | --- |
 * | 正在同步 | **只转一个 13px 小环**（不写字、不画线） | 有东西在动；底栏是写作时的余光区域 |
 * | 需要他动手 | N 处冲突 / 密钥失效 / 未导入密钥 | 只有他能解决，不说就是死锁 |
 * | 出了状况 | 离线 / 失败 / 远端列表不完整 | 沉默会被误读成「同步好了」 |
 *
 * ## ★ 不许再画底部进度横线
 *
 * 以前「正在同步」会在底栏顶边拉一条 2px 横线（`.statusbar__track`），从 0 扫到 100%。
 * 它贴着屏幕底部横穿整幅宽度，而写文档时人眼对余光里的**横向移动**最敏感：
 * 每推进一格就把注意力拽走一次，「进度条没到头」本身还在持续制造未完成感。
 *
 * 现在只转一颗 13px 的小环（与安静态图标同一个槽位 ⇒ 底栏不重排），
 * 进度数字退到悬浮说明里；想看清就去悬停 / 打开同步对话框。
 *
 * 「没开同步」也返回 `null`：同步是逐笔记本的开关，关着就是一个普通笔记本，
 * 不该常驻一句「同步 · 关」提醒他去开。
 */
/** 账号层面状态栏要知道的三件事（`account.ts` 的 `syncAccountStore` 里取）。 */
export interface SyncBarAccount {
  needsSignIn: boolean;
  disabled: boolean;
}

const SIGNED_IN: SyncBarAccount = { needsSignIn: false, disabled: false };

export function syncStatusBarInfo(state: SyncUiState, hasWorkspace: boolean, account: SyncBarAccount = SIGNED_IN): SyncBarInfo | null {
  if (!hasWorkspace) return null;

  // ① 账号层面的问题：只有用户自己能解决（重新登录 / 找管理员），而且会让所有同步都停下。
  if (account.disabled || state.status?.phase === "disabled") {
    return { tone: "error", label: "账号已被停用", title: "同步账号被管理员停用了；请联系同步服务器的管理员" };
  }
  if (account.needsSignIn || state.status?.phase === "signed-out") {
    return { tone: "error", label: "需要重新登录", title: "这台设备的同步登录已失效（密码改过，或在别处被移除了）；点击重新登录" };
  }
  if (state.reason === "signed-out") {
    return { tone: "warn", label: "未登录同步", title: "这个笔记本开着同步，但这台设备还没有登录同步账号；点击登录" };
  }
  if (state.reason === "locked") {
    return { tone: "warn", label: "待解锁", title: "这个笔记本是端到端加密的；输入加密口令解锁后才能同步" };
  }
  if (state.reason === "other-server") {
    return { tone: "warn", label: "服务器不一致", title: "这个笔记本绑的同步服务器与这台设备登录的不是同一台；点击查看" };
  }
  if (state.reason === "other-account") {
    return { tone: "warn", label: "同步账号不一致", title: "这个笔记本绑的是另一个同步账号；点击查看" };
  }
  if (state.reason === "other-tab") {
    // 冲突清单是持锁的标签页发来的；在这里也能点开处理。
    const conflicts = state.last?.conflicts.length ?? 0;
    if (conflicts > 0) return { tone: "warn", label: `${conflicts} 篇待处理`, title: "两边都改过同一篇，需要你决定保留哪一份" };
    return { tone: "warn", label: "在另一个标签页同步", title: "这个笔记本正在另一个标签页里同步；这里的改动会交给那边上传，关掉那个标签页后这里自动接手" };
  }
  if (state.reason === "gitignore-unreadable") {
    return {
      tone: "error",
      label: "忽略规则不可读",
      title: "根目录 .gitignore 读取失败；同步已暂停，避免把本应忽略的文件推上去",
    };
  }
  if (state.reason === "gitignore-invalid") {
    return {
      tone: "error",
      label: "忽略规则无效",
      title: "根目录 .gitignore 解析失败；同步已暂停，避免同步范围被意外放大",
    };
  }
  // ② 没开同步：不是异常，别常驻。
  if (state.reason === "disabled") return null;

  // ③ 正在跑
  if (state.status) {
    const text = describeSyncStatus(state.status);
    if (state.status.phase === "syncing") {
      const progress = state.status.progress;
      const known = progress !== null && progress.total > 0;
      return {
        tone: "busy",
        // 不写字：小环转起来就够了，而文字一出现按钮组就变宽、底栏会跳一下。
        label: null,
        // 进度没有消失，只是退到悬浮说明里 —— 想看得细的人自己去拿。
        title: known ? `正在同步：${progress.done} / ${progress.total} 个文件` : "正在同步…",
      };
    }
    if (state.status.phase === "idle") {
      /*
       * ★ **一切正常 ⇒ 不说话。**
       *
       * 下面三种是「同步本身成功，但有东西要你看」的情况 —— 它们才是这一位该出现的理由。
       */
      if (state.status.conflicts > 0) {
        return {
          tone: "warn",
          label: `${state.status.conflicts} 篇待处理`,
          title: text.detail ?? "两边都改过同一篇，需要你决定保留哪一份",
        };
      }
      const pendingDeletions = state.pendingDeletions?.length ?? 0;
      if (pendingDeletions > 0) {
        return {
          tone: "warn",
          label: `${pendingDeletions} 篇删除待确认`,
          title: "一次删除的文件太多，先没有同步；点击确认删除或恢复",
        };
      }
      const failed = state.last?.failures?.length ?? 0;
      if (failed > 0) {
        return {
          tone: "warn",
          label: `${failed} 个文件没同步`,
          title: state.last!.failures!.slice(0, 5).map((item) => `${item.path}：${ITEM_FAILURE_LABEL[item.stage]}（${item.message}）`).join("\n"),
        };
      }
      const suspended = state.last?.suspendedDeletes ?? 0;
      if (suspended > 0) {
        return {
          tone: "warn",
          label: `${suspended} 条删除已暂缓`,
          title: "远端说这些笔记没了，但它上次没把列表给全，所以先不删本机文件",
        };
      }
      if (state.last?.treeTruncated) {
        return {
          tone: "warn",
          label: "远端列表不完整",
          title: "这一轮没拿到完整的远端文件列表，删除判断被暂停了",
        };
      }
      /*
       * ★ 本地扫描不全（H3）：某个目录读不到（被占用 / 没权限）时，**推送侧的删除**会被挂起。
       * 必须说出来 —— 否则用户看到的是「我删了东西但远端没变」，以为同步坏了。
       */
      if (state.last?.scanIncomplete === true || (state.last?.suspendedPushDeletes ?? 0) > 0) {
        return {
          tone: "warn",
          label: "本地目录没读全",
          title: "有目录这一轮没读出来，所以没有推断删除（新增与修改照常同步）",
        };
      }
      return null;
    }
    // offline / error：都要让人看见。
    return {
      tone: text.tone === "error" ? "error" : "warn",
      label: text.label,
      title: text.detail === null ? text.label : `${text.label} — ${text.detail}`,
    };
  }

  // ④ 正在接上（正常是一瞬间；真卡住时用户至少看得见，而不是一片空白）
  if (state.phase === "attaching") {
    // 同样只转图标：接上的过程不该在底栏里换来换去。
    return { tone: "busy", label: null, title: "正在接上同步服务…" };
  }
  return null;
}
