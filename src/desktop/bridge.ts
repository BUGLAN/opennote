/**
 * The Electron preload bridge (see `electron/preload.cjs`). Everything is
 * optional: in a plain browser `window.opennote` is simply undefined and the
 * app falls back to the File System Access API or OPFS.
 */

export interface DesktopEntry {
  name: string;
  kind: "file" | "directory";
  size: number;
  mtimeMs: number;
}

/** 主进程广播的按路径变更（v2 载荷）。fs.watch 不区分增删改，`type` 仅作日志用途。 */
export interface WorkspaceFileChange {
  path: string;
  type: "add" | "update" | "delete";
}

/**
 * 工作区变更事件。`changes` 为空 ⇒ 主进程拿到了变化但拿不到路径（个别平台事件），
 * 渲染层按全量处理。应用自己的写入已在主进程源头过滤，不会出现在这里。
 */
export interface WorkspaceChangedEvent {
  v: 2;
  root: string;
  changes: WorkspaceFileChange[];
}

/* ===================================================================== *
 * 导入信封与落盘结果（`opennote.import/v1`）
 *
 * 这一组类型是「通道 ↔ 渲染层」之间的**线上形状**，字段名与 `src/lib/clip/envelope.ts` 逐字一致。
 * 契约字段名不得改名——它们是客户端与应用唯一的握手依据。
 * 全仓只在这一处定义这些名字，其它模块一律 import，不得另立同名的第二份。
 * ===================================================================== */

/** 剪藏来源。`capturedAt` 必填且必须含时区；`selection` 只参与判定、不落盘。 */
export interface ImportSource {
  url: string | null;
  title?: string | null;
  site?: string | null;
  author?: string | null;
  publishedAt?: string | null;
  capturedAt: string;
  selection?: boolean;
}

/** 落点提示。`folder` 为空 = 工作区根目录；`notePath` 只对 append/overwrite 有效。 */
export interface ImportTarget {
  folder?: string | null;
  notePath?: string | null;
}

export interface ImportAsset {
  name: string;
  mime: string;
  dataBase64?: string;
  /** 通道级扩展：附件外置时的相对路径（收件箱条目）。 */
  file?: string;
}

/** HTML 页面的一份静态资源（`format: "html"`；`path` 相对 HTML 所在目录）。 */
export interface ImportHtmlResource {
  path: string;
  mime?: string;
  dataBase64?: string;
  /** 通道级扩展：资源外置时的相对路径（收件箱条目里相对条目目录）。 */
  file?: string;
}

export interface ImportClient {
  name: "chrome-extension" | "cli" | "mcp" | "share-target" | "manual" | "other";
  version: string;
}

/** L0 导入信封。未知字段一律忽略。 */
export interface ImportEnvelope {
  spec: "opennote.import/v1";
  importId: string;
  title: string;
  body: string | null;
  /** 通道级扩展：正文外置时的相对路径（收件箱条目）。 */
  bodyFile?: string;
  source: ImportSource;
  target?: ImportTarget;
  conflict?: "new" | "append" | "skip" | "overwrite";
  tags?: string[];
  assets?: ImportAsset[];
  /** 正文格式（扩展字段，缺省 `markdown`）；`html` = 入库成只读 HTML 页面。 */
  format?: "markdown" | "html";
  /** `format: "html"` 的静态资源（CSS / JS / 图片 / 字体…），入库时内联成单文件。 */
  resources?: ImportHtmlResource[];
  client?: ImportClient;
  /** 收件箱条目附加字段。 */
  enqueuedAt?: string;
}

/** 前像凭据。`revertible: false` 时整块为 null。 */
export interface ImportPreimage {
  path: string;
  bytes: number;
  sha256: string;
}

/** API-02 回执（契约 §4.5 的 `ImportResult`）。 */
export interface ImportResult {
  status: "created" | "appended" | "deduped" | "duplicate" | "pending" | "skipped";
  importId: string;
  path: string | null;
  inboxId: string | null;
  deduped: boolean;
  dedupedBy: "importId" | "contentHash" | "sourceUrl" | null;
  /** 本次是否可逐字节回退。false 时 UI 只能承诺「移入回收站 / 看快照」。 */
  revertible: boolean;
  preimage: ImportPreimage | null;
  assets: string[];
  tags: string[];
  warnings: string[];
}

/** 契约 §6.1 的统一错误体。`detail` 不得含宿主机绝对路径、用户名、令牌。 */
export interface ImportErrorBody {
  code: string;
  message: string;
  userMessage: string;
  http: number;
  retryable: boolean;
  detail?: unknown;
}

/** 桥转交渲染层的落盘结果：**永不抛异常**，便于 IPC 序列化。 */
export type ImportOutcome =
  | { ok: true; result: ImportResult }
  | { ok: false; error: ImportErrorBody };

/** 「最近导入」记录（API-04）。 */
export interface ImportRecord {
  importId: string;
  path: string | null;
  title: string;
  client: string;
  action: string;
  at: string;
}

/** 收件箱条目状态机（5 态，逐字）。 */
export type InboxStatus = "pending" | "committing" | "committed" | "failed" | "discarded";

/**
 * 收件箱条目。`state.json` 只存 `{status,attempts,lastError,committedPath,updatedAt}`
 * 五个契约键；其余字段是渲染层从 `entry.json` 与目录名推导出来的视图字段。
 * `notePath`（UI 用的落点）与 `committedPath`（契约键的镜像）入库成功后必须一致。
 */
export interface InboxEntry {
  id: string;
  status: InboxStatus;
  attempts: number;
  lastError: string | null;
  committedPath: string | null;
  updatedAt: string;
  createdAt: number;
  title: string;
  sourceUrl: string;
  targetFolder: string | null;
  tags: string[];
  notePath: string | null;
  message: string | null;
  envelopePath: string;
}

/** 本地桥状态机的 6 个枚举（逐字）。 */
export type BridgeState = "disabled" | "stopped" | "starting" | "running" | "port-busy" | "failed";

/** 桥状态（`opennote:bridge:status` 的返回）。 */
export interface BridgeStatus {
  state: BridgeState;
  port: number | null;
  endpoint: string | null;
  tokenLast4: string | null;
  tokenSet: boolean;
  origins: string[];
  logPath: string | null;
  inboxWatch: "watch" | "poll" | "off";
  /** 实现细节：没有 dataDir 时令牌不落盘，重启后需重新生成。 */
  tokenPersisted?: boolean;
  /**
   * ㊴：是否**握有可用的明文**（即「复制」能不能用）—— 只报在不在，**绝不回显明文**。
   * 与 `tokenSet` 唯一不等的场景：升级用户的旧 `bridge.json` 只有哈希（`C29`）。
   * 桥与主进程都可能不提供这个字段；渲染层必须按 false 降级，绝不假装可复制。
   */
  tokenVisible?: boolean;
  /** 实际绑定的地址，形如 `127.0.0.1:8787`；未运行时为 `null`。 */
  address?: string | null;
  /** 上一次启动失败的原因（已脱敏）。 */
  error?: string | null;
  /** 最近一次被拒绝的来源（UI-04/R8 的拒绝记录行）。 */
  lastRejectedOrigin?: string | null;
  /** 用户偏好的起始端口。 */
  startPort?: number | null;
  /** 端口探测范围 `[起, 止]`（闭区间），与 `bridge.cjs` 的 `status()` 逐字一致。 */
  portRange?: [number, number] | null;
}

/** 撤销一次导入的结果。`mode` 如实反映实际用的回退手段。 */
export interface ImportUndoResult {
  ok: boolean;
  /** 契约要求回带落点；L2 的撤销只回 `ok`/`mode`/`message`，故这里可选。 */
  path?: string | null;
  /** `preimage` 逐字节还原；`trash` 降级为移入回收站；`snapshot` 只能看快照；`none` 什么都没做成。 */
  mode: "preimage" | "trash" | "snapshot" | "none";
  message?: string;
}

/** 收件箱变更通知（`opennote:inbox:changed`）。 */
export interface InboxChanged {
  root: string;
  pending: number;
}

/**
 * 主进程代下的图片结果（`net.downloadImages`，0.4.0）。
 *
 * 形状与扩展侧 `extension/src/content/fetch-images.js` 的返回值**逐字一致** ——
 * 应用侧只有一套组装逻辑（`lib/assets.js` 与 `lib/clip/receive.ts` 的同一份上限判定）。
 */
export interface RemoteImageResult {
  url: string;
  ok: boolean;
  /** 纯 base64（不带 `data:` 前缀），`ok:true` 时必有。 */
  base64?: string;
  byteLength?: number;
  mime?: string | null;
  /** 失败原因（中文、可直接给用户看）。 */
  error?: string;
}

/** 本地桥转交来的信封（`opennote:import:receipt`）。 */
export interface ImportReceiptRequest {
  reqId: string;
  /** 信封原文（JSON 字符串）。渲染层负责解析与校验。 */
  envelope: string;
  client: { clientName: string; clientVersion: string };
}

/** 主进程转交的导入/收件箱操作（`opennote:import:request`）。 */
export interface ImportRelayRequest {
  reqId: string;
  op: "recent" | "undo" | "log" | "inboxList" | "inboxCommit" | "inboxDiscard";
  args?: { limit?: number; importId?: string; id?: string };
}

/**
 * 转交回执的通用形状。信封那条路返回 `ImportOutcome`（结果必是 `ImportResult`）；
 * 其余操作用途不同（列表、撤销结果、void），所以这里放宽到 `unknown`——
 * 比强行断言成一个不匹配的类型更诚实。
 */
export type ImportReply =
  | { ok: true; result: unknown }
  | { ok: false; error: ImportErrorBody };

/* ===================================================================== *
 * 桌面端自更新（`opennote:update:*`）
 *
 * 唯一产地是 `electron/update.cjs` 的状态机；这里只是它回传给渲染层的**线上形状**。
 * 渲染层不掌握 URL、路径与版本 —— 它只根据 `phase` 决定画哪个图标、点了之后调哪个方法。
 * ===================================================================== */

export type UpdatePhase = "idle" | "checking" | "available" | "downloading" | "ready" | "error";

export type UpdateErrorCode =
  | "NETWORK"
  | "RATE_LIMIT"
  | "NOT_FOUND"
  | "CHECKSUM_MISMATCH"
  | "DISK_FULL"
  | "READ_ONLY_INSTALL"
  | "EXTRACT_FAILED"
  | "APPLY_FAILED"
  | "UNSUPPORTED";

/** 下载与解压共用一个进度字段，用 `kind` 区分（界面的措辞必须跟着换）。 */
export interface UpdateProgress {
  kind: "download" | "extract";
  received: number;
  total: number;
  percent: number;
}

/** 上一次覆盖安装的结果（由覆盖脚本写在 `userData/updates/result.json`）。 */
export interface UpdateApplyResult {
  ok: boolean;
  from: string;
  to: string;
  error: string | null;
}

export interface UpdateStatus {
  /** 只有「打包版 + Windows x64」为 true；false 时界面不该出现任何更新入口。 */
  supported: boolean;
  /** 当前运行版本（`app.getVersion()`）。 */
  current: string;
  phase: UpdatePhase;
  /** 识别到的最新版本（去掉 `v` 前缀）；没检查过时为 null。 */
  latest: string | null;
  /** Releases 页面地址（只读目录时给「手动下载」用）。 */
  releaseUrl: string | null;
  asset: { name: string; size: number } | null;
  progress: UpdateProgress | null;
  /** 中文、可执行、不含绝对路径。 */
  error: { code: UpdateErrorCode; message: string } | null;
  /** 安装目录可写（探测过才知道；未知时按 true 处理）。 */
  canAutoInstall: boolean;
  checkedAt: string | null;
  /** 只在启动后**第一次** `status` 上出现一次：上次覆盖的结果，界面据此弹一次提示。 */
  applyResult?: UpdateApplyResult | null;
}

export interface DesktopWriteResult {
  /** `false` = 内容存好了，但文件权限没能保持成和保存前一样。 */
  samePermissions: boolean;
}

export interface OpennoteBridge {
  isElectron: true;
  platform: string;
  version: string;
  fs: {
    list(root: string, relPath: string): Promise<DesktopEntry[]>;
    readText(root: string, relPath: string): Promise<string>;
    readBytes(root: string, relPath: string): Promise<Uint8Array>;
    writeText(root: string, relPath: string, text: string): Promise<DesktopWriteResult>;
    writeBytes(root: string, relPath: string, data: Uint8Array): Promise<DesktopWriteResult>;
    mkdir(root: string, relPath: string): Promise<void>;
    remove(root: string, relPath: string, options?: { recursive?: boolean }): Promise<void>;
    move(root: string, from: string, to: string): Promise<void>;
    exists(root: string, relPath: string): Promise<boolean>;
    stat(root: string, relPath: string): Promise<{ size: number; mtimeMs: number } | null>;
    /**
     * Re-authorise a workspace root for this session. The main process only
     * accepts roots it already trusts (picked through the native dialog, or
     * listed in its persisted recent-workspaces.json); everything else resolves
     * to `false`. Every `fs` call for an unauthorised root is rejected with
     * 「未授权的工作区目录」.
     */
    authorizeRoot(root: string): Promise<boolean>;
    /** Start watching an authorised workspace for external changes (debounced). */
    watchWorkspace(root: string): Promise<boolean>;
    /** Stop watching a workspace. */
    unwatchWorkspace(root: string): Promise<boolean>;
    /** Subscribe to debounced workspace-change events; returns an unsubscribe function. */
    onWorkspaceChanged(callback: (event: WorkspaceChangedEvent | string) => void): () => void;
  };
  dialog: {
    pickFolder(): Promise<string | null>;
    pickSaveFile(options: { defaultName: string; filters?: { name: string; extensions: string[] }[] }): Promise<string | null>;
    saveFile(absolutePath: string, data: Uint8Array | string): Promise<boolean>;
  };
  shell: {
    showItemInFolder(absolutePath: string): Promise<void>;
    openExternal(url: string): Promise<void>;
  };
  app: {
    getRecentWorkspaces(): Promise<string[]>;
    /** Only roots the main process already trusts can be added (see fs.authorizeRoot). */
    addRecentWorkspace(absolutePath: string): Promise<void>;
    /**
     * The main process is closing the window and asks the renderer to flush
     * pending writes. Call `flushDone()` when finished (or immediately when
     * there is nothing to flush); the main process gives up after ~1500ms
     * anyway, so a missing handler never blocks the close.
     */
    onFlushRequest(callback: () => void): () => void;
    /** Tell the main process the flush finished (idempotent). */
    flushDone(): void;
  };
  /**
   * 自绘窗口按钮的控制面（`src/components/WindowControls.tsx`）。
   *
   * 原生按钮在 macOS / Windows / Linux 上都不再出现（见 `main.cjs` 文件顶部的说明），
   * 三个动作与最大化状态全部走这里。`setTitleBarOverlay` 已随原生按钮一起删除。
   */
  window: {
    minimize(): Promise<void>;
    /** 「最大化 ↔ 还原」两态切换（当前最大化时还原）。 */
    toggleMaximize(): Promise<void>;
    /** 与点系统关闭按钮同一条路径（含 D11 落盘握手）。 */
    close(): Promise<void>;
    getState(): Promise<{ maximized: boolean }>;
    /**
     * 把窗口的**原生底色**同步成当前主题的纸色。
     *
     * 窗口创建时只能写死一个底色（默认主题是浅色），深色主题下关窗/缩放时页面一被
     * 销毁就会露出它 —— 表现为「闪一下白」。页面起来后与主题变化时各同步一次即可。
     * 主进程只接受 CSS 颜色字面量，非法值忽略并返回 `false`。
     */
    setBackground(color: string): Promise<boolean>;
    /** 订阅最大化状态变化；返回退订函数。 */
    onChanged(callback: (state: { maximized: boolean }) => void): () => void;
  };
  /**
   * 本地桥的控制面（`opennote:bridge:*`）。设置面板**只经 IPC 读状态**——
   * 绝不为了它放开 CSP `connect-src`，页面也不会去 fetch 本地 HTTP。
   * arity 与频道名由 `scripts/ipc-safety-check.cjs` 冻结：一律只追加。
   */
  bridge: {
    status(): Promise<BridgeStatus>;
    start(options?: { port?: number }): Promise<BridgeStatus>;
    stop(): Promise<BridgeStatus>;
    /** 唯一一次返回令牌明文；服务端只存 sha256。 */
    newToken(options?: { origin?: string }): Promise<{ token: string; last4: string }>;
    /**
     * ㊴（原 ㊲，存储位置由 ㊴ 改为落盘）：取回**当前**令牌明文（整窗重载后仍可复制）。**绝不轮换令牌** ——
     * 那是 `newToken()` 的职责。本会话不再持有时返回 `null`，绝不假装可用。
     */
    token(): Promise<{ token: string | null }>;
    removeOrigin(options: { origin: string }): Promise<BridgeStatus>;
    openLog(): Promise<void>;
    /**
     * R8「记录本地接口日志」。**必须在启动时推一次**（主进程默认 `true`），
     * 否则用户上次关掉的开关会在重启后失效。关掉后既有日志不删除，只是不再增长。
     */
    setLogEnabled(options: { enabled: boolean }): Promise<{ enabled: boolean }>;
    /**
     * 交付模式（00 号 §6.14㉕）。把 `ui.importConflict` 推给主进程，桥据此在
     * `/v1/health` 与 `/v1/workspace` 里如实回报 `inboxMode`——客户端由此知道
     * 「这次导入会不会先进收件箱」，而不是猜。
     */
    setInboxMode(options: { mode: "inbox" | "direct" }): Promise<{ mode: "inbox" | "direct" }>;
  };
  /** 导入相关的只读查询与撤销（`opennote:import:*`、`opennote:inbox:*`）。 */
  import: {
    recent(options?: { limit?: number }): Promise<ImportRecord[]>;
    undo(options: { importId: string }): Promise<ImportUndoResult>;
    log(options?: { limit?: number }): Promise<unknown[]>;
    inboxList(): Promise<InboxEntry[]>;
    inboxCommit(options: { id: string; folder?: string | null }): Promise<ImportResult>;
    inboxDiscard(options: { id: string }): Promise<void>;
    /**
     * 回执一次主进程转交（信封或收件箱操作）。必须与 `reqId` 一一对应。
     * 传 `ImportOutcome` 而不是抛异常：主进程侧 `ipcMain.handle` 会把异常
     * 退化成字符串，`code`/`http` 会丢，桥就没法把 `IMP-4008` 映射成 422。
     */
    replyToImport(reqId: string, outcome: ImportReply): void;
  };
  /**
   * 主进程代下的网络图片（剪藏配图落地用，0.4.0）。
   *
   * 为什么必须有这一层：桌面 CSP 是 `img-src 'self' file: data: blob:` —— 远程配图在
   * 界面里根本加载不了；扩展侧（MV3）的 `host_permissions` 只有 127.0.0.1 的十条，
   * 跨站图拿不到字节。主进程没有这两道限制。
   *
   * **只下载**：落盘与正文引用改写全在渲染层的入库管线里（`lib/clip/receive.ts` 是唯一产地）。
   */
  net: {
    /** `referer` = 剪藏来源页地址（CDN 常按它放行）；非法值在主进程被忽略。 */
    downloadImages(options: { urls: string[]; referer?: string | null }): Promise<RemoteImageResult[]>;
  };
  /**
   * `opennote://` 深链（00 号 §6.14㉛）。**未实现或非法的链接不会走到这里**——
   * 主进程用系统对话框如实告知「暂不支持」，绝不静默无反应（0.2.0 那个
   * 「打开 Opennote 设置」死按钮就是协议从未注册导致的）。
   */
  onDeepLink(callback: (
    link:
      | { ok: true; kind: "settings"; section: "import" }
      | { ok: true; kind: "open"; path: string }
      | { ok: true; kind: "sync-callback"; code: string | null; state: string; error: string | null; message: string | null; github: string | null }
      | { ok: true; kind: "sync-sign-in"; server: string | null; email: string | null },
  ) => void): () => void;
  /**
   * 桌面端自更新（`opennote:update:*`）。只有打包版 Windows x64 上
   * `status().supported` 才为真；其余平台界面不显示更新入口。
   */
  update: {
    status(): Promise<UpdateStatus>;
    /** `force` 只绕过「30 秒冷却」，不改变检查内容。 */
    check(options?: { force?: boolean }): Promise<UpdateStatus>;
    download(): Promise<UpdateStatus>;
    cancel(): Promise<UpdateStatus>;
    /** 由主进程先走落盘握手再关窗覆盖；`reason` 为 `NOT_READY`/`CANCELLED`/`UNSUPPORTED`。 */
    restart(): Promise<{ ok: boolean; reason?: string }>;
    /** 状态与下载进度变化（主进程已节流）；返回退订函数。 */
    onChanged(callback: (status: UpdateStatus) => void): () => void;
  };
  /** 收件箱目录变化（独立 watcher，去抖 450ms）；浏览器后端下不可用。 */
  onInboxChanged(callback: (changed: InboxChanged) => void): () => void;
  /**
   * 本地桥转交来的信封。回调必须用 `import.replyToImport(reqId, outcome)`
   * 回执——桥在等这个回执才能写出 HTTP 响应。
   */
  onImportReceipt(callback: (request: ImportReceiptRequest) => void): () => void;
  /** 主进程转交的导入/收件箱操作（`recent`/`undo`/`log`/收件箱三件套）。 */
  onImportRequest(callback: (request: ImportRelayRequest) => void): () => void;
}

export function desktopBridge(): OpennoteBridge | null {
  if (typeof window === "undefined") return null;
  const value = (window as unknown as { opennote?: OpennoteBridge }).opennote;
  return value?.isElectron ? value : null;
}
