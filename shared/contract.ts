/**
 * 线上契约：`/v1/*` 的类型 + **运行期校验**。
 *
 * ## 为什么契约只有一处定义
 *
 * 单仓的直接好处（§1.6）：**`server/` 与 `src/` import 同一个文件**，没有契约包、没有版本钉死、
 * 没有跨仓漂移。所以这里的每一个类型都同时是「服务端要产出的」与「客户端要消费的」。
 *
 * ## 为什么用 zod（§11.3 C 已拍板：要）
 *
 * **服务端永远不要相信线上来的东西**。zod 一份定义两用：产出 TS 类型 + 运行期校验，
 * 不会像手写校验器那样与类型各自漂移。客户端也用同一份 schema 校验服务端响应
 * （自己写错的响应同样要能发现）。
 *
 * ## `PROTOCOL_VERSION` 是运行期闸门，不是装饰
 *
 * `/v1/health` 与每库的 `syncinfo` 都带它；客户端**不匹配就拒绝同步并提示升级**。
 * 它防的**不是**「两仓版本错配」（单仓没有这个问题），而是**用户机器上装着旧客户端**
 * （§11.3 第 2 条纪律）。
 *
 * ## 刻意留白
 *
 * **没有「找回密钥」的端点，也不该有**（§4.7）。密钥是用户唯一的秘密，服务端从没存过它。
 * 契约里看不到相关 endpoint 是设计，不是遗漏。
 */

import { z } from "zod";

/**
 * 线上协议版本（整数）。**唯一产地**：`/v1/health`、库内 `syncinfo`、客户端固件里的期望值
 * 都必须是这一个（§10.1 F3 会断言三处一致）。
 *
 * 改动纪律：任何**破坏性**的线上形状变更都要 +1，并同时提升客户端的最低可接受版本。
 *
 * v2（2026-11-02）：账号从「密钥即身份」换成邮箱 + 密码 + 会话令牌。
 * 文件协议本身没变，但 v1 客户端已经无法登录，所以一起抬高最低版本。
 */
export const PROTOCOL_VERSION = 2;

/** 客户端能接受的最低协议版本；服务端报出更低的版本时拒绝同步并提示升级。 */
export const MIN_SUPPORTED_PROTOCOL_VERSION = 2;

/* --------------------------------------------------------------- 基础形状 */

/** 笔记本的加密模式（§1.4）。`none` = 明文、可共享；`user-key` = E2EE、v1 不可共享。 */
export const cryptoModeSchema = z.enum(["none", "user-key"]);
export type CryptoMode = z.infer<typeof cryptoModeSchema>;

/**
 * 新建笔记本时的**默认**加密模式。
 *
 * ## ★ P4 要改的就是**这一行**（已拍板的决定）
 *
 * 现在的值是 `"none"`（明文优先：先让同步跑起来，P4 再翻成 `"user-key"`）。
 * 到 P4「E2EE 全量」时把这里改成 `"user-key"` 即可 —— **只有这一处**。
 *
 * 所以它必须是一个**具名常量**而不是散落的字面量：默认值一旦有第二份拷贝，
 * 就会出现「服务端按 `none` 建、客户端按 `user-key` 解」这种**半翻**状态，
 * 而症状是「新建的笔记本打不开」（且只在某些入口复现）。
 *
 * ⚠️ **不要**把它与 `server/src/notebooks.ts` 的 `CRYPTO_MODE_SHAREABLE` 混为一谈：
 * 那个是「**哪种模式可以共享**」的语义常量（§1.4：E2EE 笔记本 v1 不可共享），
 * 即使 P4 翻了默认值，它也**必须**保持 `"none"`。
 */
export const DEFAULT_CRYPTO_MODE: CryptoMode = "none";

/** 成员角色（§4.3 `memberships.role`）。 */
export const roleSchema = z.enum(["owner", "editor", "viewer"]);
export type Role = z.infer<typeof roleSchema>;

/** 设备平台（§4.3 `devices.platform`）。 */
export const platformSchema = z.enum(["desktop", "android", "web"]);
export type Platform = z.infer<typeof platformSchema>;

/**
 * 文档标识 `did` 的形状。
 *
 * 模式 A = `f:` + base64url；模式 B = `h:` + hex（由客户端的 `idKey` 算出，服务端**验不出**）。
 * 服务端只校验前缀与字符集，**绝不尝试解密**（§3.8 防线 1、红线 3）。
 *
 * ## `m:` —— 每个笔记本一条的**元记录**
 *
 * `did↔path` 映射表（见 `src/sync/crypto.ts` 的 `encodePathMap`）必须能上云，
 * 否则**全新设备一个文件都拉不下来**：模式 B 的 did 不可逆，而映射表按设计
 * 只存在本地（`.opennote/sync.json`，§3.11 要求它绝不能跨端）。
 *
 * 所以它需要一个**自己的标识**。用 `f:` / `h:` 都不行：
 *
 * - `f:` 是「明文路径的 base64url」，映射表不是一条文件；
 * - `h:` 是「某个真实路径的 HMAC」，而映射表要**记录**那些 HMAC ——
 *   拿其中一个当自己的 id 会让它看起来像一条普通文件（然后被当成文件去拉）。
 *
 * `m:` 明确表达「这是一条**元**记录，不是文件内容」。目前只有一条：
 * `m:pathmap`（每个笔记本一份，覆盖式更新）。
 *
 * ⚠️ **服务端仍然只看前缀与字符集**：它不知道 `m:pathmap` 里是什么
 * （那是用 `encRoot` 派生的密钥加密的，服务端没有 `encRoot`）。
 */
export const DID_PREFIXES = ["f:", "h:", "m:"] as const;

/** 明文路径上限。`PUT /v1/file` 的服务端校验与 tree/changes 契约共用这个数。 */
export const MAX_DOC_PATH_LENGTH = 1024;

/** 路径映射表的固定 `did`（每个笔记本一份，覆盖式更新）。 */
export const PATH_MAP_DID = "m:pathmap";

export const didSchema = z
  .string()
  .min(3)
  .max(512)
  .refine((value) => DID_PREFIXES.some((prefix) => value.startsWith(prefix)), {
    message: "did 必须以 f: / h: / m: 开头",
  })
  .refine((value) => /^[fhm]:[A-Za-z0-9_-]+$/.test(value), { message: "did 的字符集不合法" });

/** `accountId`：客户端生成的 32 位十六进制（16B 随机，公开）。 */
export const accountIdSchema = z.string().regex(/^[0-9a-f]{32}$/, "accountId 必须是 32 位小写十六进制");

/** `notebookId`：uuid（对外）。不透明，不可枚举（§3.1）。 */
export const notebookIdSchema = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, "notebookId 必须是 uuid");

/** `deviceId`：客户端生成的 32 位十六进制（与 `src/sync/device.ts` 同一形状）。 */
export const deviceIdSchema = z.string().regex(/^[0-9a-f]{32}$/, "deviceId 必须是 32 位小写十六进制");

/**
 * 检查点游标：**不透明字符串**，不是数字（§4.7 设计点 4）。
 *
 * CouchDB 2.0 起 update sequence 可以是任意 JSON，所以契约按字符串设计，
 * 客户端**不许**解析它、比较它、或假设它单调可加。
 */
export const cursorSchema = z.string().min(1).max(1024);

/**
 * `PUT /v1/checkpoint` 的请求体。
 *
 * `deviceId` 必须与当前设备会话的 `sessions.device_id` 相同；服务端不能相信
 * 请求体里的设备身份，否则只读成员也能覆盖其他设备的检查点。`strict()` 同时
 * 拒绝未知字段，避免将来悄悄扩大 `_local` 文档的写入面。
 */
export const checkpointRequestSchema = z
  .object({
    deviceId: deviceIdSchema,
    cursor: cursorSchema,
    name: z.string().max(120).optional(),
    platform: platformSchema.optional(),
  })
  .strict();
export type CheckpointRequest = z.infer<typeof checkpointRequestSchema>;

/** `sha256(...)` 或 `ehash` 的十六进制形态。 */
export const contentIdSchema = z.string().regex(/^[0-9a-f]{64}$/, "内容标识必须是 64 位小写十六进制");

/* ------------------------------------------------------------------ 账号 */

export const quotaSchema = z.object({
  bytesUsed: z.number().int().nonnegative(),
  bytesLimit: z.number().int().nonnegative(),
  notebooks: z.number().int().nonnegative(),
  notebooksLimit: z.number().int().nonnegative(),
});
export type Quota = z.infer<typeof quotaSchema>;

export const emailSchema = z.string().trim().min(3).max(254);
export const passwordSchema = z.string().min(1).max(256);
export const displayNameSchema = z.string().trim().max(80);

/** 设备的操作系统（设备列表显示「macOS · 桌面端」用）。 */
export const deviceOsSchema = z.enum(["macos", "windows", "linux", "android", "ios", "other"]);
export type DeviceOs = z.infer<typeof deviceOsSchema>;

/** 登录时一并登记的设备信息。设备名在登录表单里就填好，不再出现「未命名设备」。 */
export const deviceDescriptorSchema = z.object({
  deviceId: deviceIdSchema,
  name: z.string().trim().min(1).max(120),
  platform: platformSchema,
  os: deviceOsSchema.optional(),
  clientVersion: z.string().max(40).optional(),
});
export type DeviceDescriptor = z.infer<typeof deviceDescriptorSchema>;

/** `POST /v1/auth/login`。 */
export const loginRequestSchema = z.object({
  email: emailSchema,
  password: passwordSchema,
  device: deviceDescriptorSchema,
});
export type LoginRequest = z.infer<typeof loginRequestSchema>;

/** `POST /v1/auth/setup`：零账号时建第一个管理员（网页初始化页用）。 */
/** `POST /v1/auth/github/exchange`：GitHub 回调发的一次性码 + 客户端的 PKCE verifier。 */
export const githubExchangeRequestSchema = z.object({
  code: z.string().min(8).max(256),
  verifier: z.string().min(43).max(128),
  device: deviceDescriptorSchema,
});

/**
 * 加密口令的 KDF 参数（阶段 ④）。口令只在客户端用：scrypt(口令, salt) → wrapKey → 解开 encRoot。
 * 参数随包装一起存在服务端，以后调高参数时旧包装仍能解。
 */
export const kdfParamsSchema = z.object({
  alg: z.literal("scrypt"),
  N: z.number().int().min(1024).max(2 ** 20),
  r: z.number().int().min(1).max(32),
  p: z.number().int().min(1).max(16),
  /** base64url，16 字节以上。 */
  salt: z.string().min(16).max(128),
});
export type KdfParams = z.infer<typeof kdfParamsSchema>;

/** `GET /v1/me/encryption` */
export const encryptionStateSchema = z.union([
  z.object({ configured: z.literal(false) }),
  z.object({ configured: z.literal(true), wrappedEncRoot: z.string().min(1), kdf: kdfParamsSchema }),
]);
export type EncryptionState = z.infer<typeof encryptionStateSchema>;

/** `PUT /v1/me/encryption`：`expected` 是服务端当前那一份（第一次设置时为 null），对不上就 409。 */
export const encryptionUpdateRequestSchema = z.object({
  wrappedEncRoot: z.string().min(16).max(1024),
  kdf: kdfParamsSchema,
  expected: z.string().nullable(),
});

/** X25519 公钥：原始 32 字节的 base64url。 */
export const pairingPublicKeySchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/, "公钥形状不对");

export const pairingCreateRequestSchema = z.object({ publicKey: pairingPublicKeySchema });
export const pairingClaimRequestSchema = z.object({
  code: z.string().regex(/^\d{6}$/, "配对码是 6 位数字"),
  publicKey: pairingPublicKeySchema,
  device: deviceDescriptorSchema,
});
export const pairingApproveRequestSchema = z.object({ sealed: z.string().min(16).max(2048).nullable() });
export const pairingResultRequestSchema = z.object({ claimToken: z.string().min(16).max(128) });

export const setupRequestSchema = z.object({
  email: emailSchema,
  password: passwordSchema,
  displayName: displayNameSchema.optional(),
});
export type SetupRequest = z.infer<typeof setupRequestSchema>;

/** `GET /v1/me`：当前登录的账号。 */
/** 账号能用哪些方式登录：有没有密码，绑了哪个 GitHub（login，没绑是 null）。 */
export const loginMethodsSchema = z.object({ password: z.boolean(), github: z.string().nullable() });
export type LoginMethods = z.infer<typeof loginMethodsSchema>;

export const meSchema = z.object({
  accountId: accountIdSchema,
  email: z.string().nullable(),
  displayName: z.string().nullable(),
  isAdmin: z.boolean(),
  quota: quotaSchema,
  loginMethods: loginMethodsSchema,
  /** 这次请求用的会话属于哪台设备（控制台会话为 null）。 */
  deviceId: deviceIdSchema.nullable(),
});
export type Me = z.infer<typeof meSchema>;

/** 登录 / 接受邀请成功：不透明令牌（明文只出现这一次）+ 账号。 */
export const sessionResponseSchema = z.object({
  token: z.string().min(16),
  me: meSchema,
});
export type SessionResponse = z.infer<typeof sessionResponseSchema>;

export const meUpdateRequestSchema = z.object({ displayName: displayNameSchema.nullable() });
export type MeUpdateRequest = z.infer<typeof meUpdateRequestSchema>;

export const passwordChangeRequestSchema = z.object({
  currentPassword: z.string().max(256),
  newPassword: passwordSchema,
});
export type PasswordChangeRequest = z.infer<typeof passwordChangeRequestSchema>;

/** `GET /v1/auth/invites/:code`：`/join` 页显示的邀请内容。 */
export const inviteInfoSchema = z.object({
  email: z.string().nullable(),
  grantAdmin: z.boolean(),
  quotaBytes: z.number().int().nonnegative(),
  expiresAt: z.number().int().nonnegative().nullable(),
  /** 发邀请的人（显示名或邮箱）；CLI 发的是 null。 */
  invitedBy: z.string().nullable(),
});
export type InviteInfo = z.infer<typeof inviteInfoSchema>;

export const inviteAcceptRequestSchema = z.object({
  email: emailSchema,
  password: passwordSchema,
  displayName: displayNameSchema.optional(),
});
export type InviteAcceptRequest = z.infer<typeof inviteAcceptRequestSchema>;

export const passwordResetInfoSchema = z.object({ email: z.string().nullable() });
export const passwordResetRequestSchema = z.object({ password: passwordSchema });

/* ------------------------------------------------------------------ 设备 */

/** 旧的设备登记接口（`POST /v1/devices`）。v2 起设备在登录时登记，这个接口只刷新信息。 */
export const deviceRegisterRequestSchema = z.object({
  deviceId: deviceIdSchema,
  name: z.string().max(120).optional(),
  platform: platformSchema,
});
export type DeviceRegisterRequest = z.infer<typeof deviceRegisterRequestSchema>;

/** `GET /v1/me/devices` 的一行。`active = false` 表示已被移除（会话全部吊销）。 */
export const deviceInfoSchema = z.object({
  deviceId: deviceIdSchema,
  name: z.string().nullable(),
  platform: platformSchema.nullable(),
  os: deviceOsSchema.nullable(),
  clientVersion: z.string().nullable(),
  createdAt: z.number().int().nonnegative(),
  lastSeenAt: z.number().int().nonnegative().nullable(),
  current: z.boolean(),
  active: z.boolean(),
});
export type DeviceInfo = z.infer<typeof deviceInfoSchema>;

/* ---------------------------------------------------------------- 笔记本 */

export const notebookSummarySchema = z.object({
  notebookId: notebookIdSchema,
  name: z.string().min(1).max(200),
  role: roleSchema,
  cryptoMode: cryptoModeSchema,
  protocolVersion: z.number().int().positive(),
  createdAt: z.number().int().nonnegative(),
});
export type NotebookSummary = z.infer<typeof notebookSummarySchema>;

export const notebookCreateRequestSchema = z.object({
  name: z.string().min(1).max(200),
  /**
   * 默认 `none`（§11.3 A 已拍板）：P2 先跑通明文同步，P4 上线 E2EE 时把默认值改成 `user-key`。
   * **已建的明文笔记本不会自动变密文**（那需要客户端做一次加密迁移，v1 不做）。
   */
  cryptoMode: cryptoModeSchema.default(DEFAULT_CRYPTO_MODE),
});
export type NotebookCreateRequest = z.infer<typeof notebookCreateRequestSchema>;

export const notebookInviteCreateRequestSchema = z.object({
  role: roleSchema.exclude(["owner"]),
  expiresInSeconds: z.number().int().positive().max(60 * 60 * 24 * 365).optional(),
  maxUses: z.number().int().positive().max(1000).optional(),
});
export type NotebookInviteCreateRequest = z.infer<typeof notebookInviteCreateRequestSchema>;

/** 加入笔记本（§1.5：共享不需要用户名，owner 发一次性邀请码）。 */
export const notebookJoinRequestSchema = z.object({ code: z.string().min(8).max(256) });
export type NotebookJoinRequest = z.infer<typeof notebookJoinRequestSchema>;

export const notebookJoinResponseSchema = z.object({
  notebookId: notebookIdSchema,
  role: roleSchema,
  cryptoMode: cryptoModeSchema,
});
export type NotebookJoinResponse = z.infer<typeof notebookJoinResponseSchema>;

export const inviteCreatedResponseSchema = z.object({
  code: z.string().min(8).max(256),
  expiresAt: z.number().int().nonnegative().nullable(),
  maxUses: z.number().int().positive(),
});
export type InviteCreatedResponse = z.infer<typeof inviteCreatedResponseSchema>;

/* ------------------------------------------------------------ 公开分享 */

/**
 * 公开分享的 id：128 位随机数的 base64url（22 个字符）。它就是公开链接里的那一段，
 * 拿到它 = 能看这份快照，所以必须不可猜。
 */
export const shareIdSchema = z.string().regex(/^[A-Za-z0-9_-]{22}$/, "分享 id 形状不对");

/**
 * `POST /v1/shares?name=<文件名>`（请求体是文件的原始字节）的响应。
 *
 * ★ 分享是**一次性快照**：服务端存下的是这一次上传的字节，之后本地怎么改都不会更新它，
 * 它也不参与同步。要新内容就再分享一次（得到一个新 id）。
 *
 * `url` 是只读网页（`/s/<id>`），`rawUrl` 是原文件本身（`/s/<id>/raw`）。两者都按服务端的
 * 对外地址（`EXTERNAL_BASE_URL`）拼，客户端原样展示即可。
 */
export const shareCreatedSchema = z.object({
  id: shareIdSchema,
  url: z.string().url(),
  rawUrl: z.string().url(),
  name: z.string().min(1).max(255),
  size: z.number().int().nonnegative(),
  createdAt: z.number().int().nonnegative(),
});
export type ShareCreated = z.infer<typeof shareCreatedSchema>;

/* ------------------------------------------------------------ 同步数据面 */

/**
 * 列树的一条（**紧凑投影，不含正文**，§4.7）。
 *
 * `hash` 与 `ehash` 至少有一个：明文模式给 `hash`，E2EE 只给 `ehash`
 * （`ehash` 必须是 HMAC，否则服务端能判断「两篇内容是否相同」，§3.9 第 2 条）。
 */
export const treeEntrySchema = z
  .object({
    did: didSchema,
    /**
     * **明文模式**下这一条的工作区相对路径。
     *
     * 为什么要有它：**新设备**本地没有任何路径，而 `did → path` 反查只能靠
     * 「把所有已知路径各算一次 did」。明文模式下 `did = "f:" + base64url(path)` 可逆，
     * 所以服务端直接把 `path` 带回来最省事（§3.3 表「模式 A：服务端能看到路径」那一行）。
     *
     * ⚠️ **E2EE 下必须缺省** —— 服务端看不到明文路径，也**不许**试图解密（红线 3）。
     * 那时新设备只能靠「全树解密」重建映射（§2.2）。
     */
    path: z.string().min(1).max(MAX_DOC_PATH_LENGTH).optional(),
    hash: contentIdSchema.optional(),
    ehash: contentIdSchema.optional(),
    size: z.number().int().nonnegative().optional(),
    esize: z.number().int().nonnegative().optional(),
    rev: z.string().min(1).max(256),
    deleted: z.boolean().optional(),
  })
  .refine((entry) => Boolean(entry.hash) || Boolean(entry.ehash), {
    message: "tree 条目必须带 hash 或 ehash",
  });
export type TreeEntry = z.infer<typeof treeEntrySchema>;

/**
 * `GET /v1/tree` 的响应。
 *
 * ⚠️ **`truncated` 是「禁止推断删除」的开关**（§6.4 规则 1、§4.7 设计点 6）：
 * 为真时只做新增与更新，**全部删除一律挂起待确认**。少取一页就被当成「远端删了」
 * 是这套设计里最严重的误删来源。
 */
export const treeResponseSchema = z.object({
  cursor: cursorSchema.nullable(),
  truncated: z.boolean(),
  /**
   * 下一页的 `startkey`（**原始行的最后一条**，不是过滤后可见条目的最后一条）。
   *
   * 为什么需要它：服务端按**原始行**分页，而客户端看到的 `files` 已经过滤掉了
   * `_design/`、`_local/`、`syncinfo`、墓碑与坏条目。若客户端拿「可见条目的最后一条」
   * 当锚点，一旦整页都被过滤掉就**无锚可前进** —— 只能放弃翻页（删除永久挂起、后面的页
   * 也永远拉不到）。服务端把真实锚点带回来，这条路就不存在了。
   *
   * 老服务端没有这个字段 ⇒ 客户端回退到旧行为（可见条目锚点）。
   */
  nextStartKey: z.string().min(1).optional(),
  files: z.array(treeEntrySchema),
});
export type TreeResponse = z.infer<typeof treeResponseSchema>;

export const changeOpSchema = z.enum(["add", "update", "delete"]);
export type ChangeOp = z.infer<typeof changeOpSchema>;

/**
 * `GET /v1/changes` 的响应。
 *
 * `resync: true` = 游标过期（日志已经回溯不到），客户端退化成全树比对
 * —— 这是 Joplin 的 `resyncRequired` 语义（§6.4 规则 2）。
 */
export const changesResponseSchema = z.object({
  cursor: cursorSchema.nullable(),
  resync: z.boolean().optional(),
  /**
   * **这一页没装下**（CouchDB 还有 `pending` 条）。
   *
   * 客户端据此决定「敢不敢只按这一页办事」：为真时**必须**退回整树比对，
   * 否则会漏掉后面那些变更，然后把游标推过去 —— 那些变更就**永远拉不到了**。
   */
  truncated: z.boolean().optional(),
  changes: z.array(
    z.object({
      did: didSchema,
      op: changeOpSchema,
      /** 明文模式下这一条的工作区相对路径（服务端可逆地解出来，省客户端一次反查失败）。 */
      path: z.string().min(1).max(MAX_DOC_PATH_LENGTH).optional(),
      /** 明文模式的内容标识。 */
      hash: contentIdSchema.optional(),
      /** E2EE 的内容标识。 */
      ehash: contentIdSchema.optional(),
    }),
  ),
});
export type ChangesResponse = z.infer<typeof changesResponseSchema>;

/**
 * `POST /v1/files` 的响应：**一次取多条正文**。
 *
 * ## 为什么需要它
 *
 * 只按 `/v1/file` 一条一条取，请求数就**等于文件数**。500 篇笔记 = 500 个请求，
 * 于是：吞吐被「每次往返」钉死（实测串行 5 篇/秒），而且**限流必须跟着文件数走**
 * （服务端 `ACCOUNT_REQUESTS_PER_MINUTE` 是按请求数算的，不是按字节）。
 *
 * 批量之后：500 篇 = 10 个请求。代价是正文要 base64（+33% 传输量）——
 * 对这个「文件多、文件小」的场景（笔记通常几百字节）是净赚；
 * 大附件（图片）另有一条阈值，超过了仍走单条 `/v1/file`（见 provider 的实现）。
 *
 * ## 为什么是 `data` 而不是 `bytes`
 *
 * JSON 里放二进制只能编码。选 base64（带填充）而不是别的，是因为它在
 * 四个宿主（Electron / 浏览器 / WebView / Node）上都有现成实现，
 * 且 `atob`/`btoa` 在客户端不需要额外依赖。
 */
export const filesBatchResponseSchema = z.object({
  files: z.array(
    z.object({
      did: didSchema,
      hash: contentIdSchema,
      rev: z.string().min(1).max(256),
      data: z.string(),
    }),
  ),
});
export type FilesBatchResponse = z.infer<typeof filesBatchResponseSchema>;

/** `POST /v1/files` 的请求体。 */
export const filesBatchRequestSchema = z.object({
  dids: z.array(didSchema).min(1).max(200),
});
export type FilesBatchRequest = z.infer<typeof filesBatchRequestSchema>;

/**
 * `POST /v1/files` 一次请求的**整批原始字节上限**（base64 之前），也是服务端默认值。
 *
 * 为什么单条够小、整批仍会打爆内存：路由会把每条正文读成 `Uint8Array`、转成 base64、
 * 再合成一份 JSON 响应。只校验单条时，200 × 32 MiB 的「合规」请求能让 Node 同时持有
 * 数 GiB 的原始字节 + base64 字符串 + `JSON.stringify` 的副本。
 *
 * 8 MiB 的取舍：正常客户端一批最多 50 条 / 512 KiB（`src/sync/engine.ts` 的
 * `PULL_BATCH_BYTES`），有 16 倍余量；而最坏情况单请求的驻留内存被压在
 * 约 `limit × 3 + 单条上限`，不再随 did 数量线性膨胀。超过时整批 413（不静默截断），
 * 客户端按「对半拆批」缩小批次，单条仍超限时才退回 `/v1/file`。
 */
export const FILES_BATCH_MAX_BYTES = 8 * 1024 * 1024;

/** `PUT /v1/files` 一次最多多少条。 */
export const FILES_WRITE_MAX_ITEMS = 50;

/**
 * `PUT /v1/files` 的请求体：**一次写多条正文**。
 *
 * 逐条的规则与 `PUT /v1/file` 完全相同（CAS、内容标识、配额、上限）；字段形状刻意放宽，
 * 某一条的标识或路径不合法由那一条自己的结果说明，不让整批失败。
 */
export const filesWriteRequestSchema = z.object({
  files: z
    .array(
      z.object({
        did: z.string(),
        /** 明文模式的工作区相对路径；E2EE 不给。 */
        path: z.string().optional(),
        hash: z.string(),
        /** CAS 依据：上次同步时远端那一版的内容标识；`null` = 远端还没有这一条。 */
        baseHash: z.string().nullable(),
        /** 正文的 base64（带填充）。 */
        data: z.string(),
      }),
    )
    .min(1)
    .max(FILES_WRITE_MAX_ITEMS),
});
export type FilesWriteRequest = z.infer<typeof filesWriteRequestSchema>;

/** 逐条结果，顺序与请求一致。`status` 就是单条接口会回的 HTTP 状态（200 / 201 / 409 / 413 / 400 / 5xx）。 */
export const filesWriteResponseSchema = z.object({
  results: z.array(
    z.object({
      did: z.string(),
      status: z.number().int(),
      hash: contentIdSchema.optional(),
      rev: z.string().optional(),
      /** 409：远端当前那一版（已删除时为 `null`）。 */
      current: z.object({ hash: z.string().nullable(), rev: z.string().nullable() }).nullable().optional(),
      error: z.string().optional(),
      code: z.string().optional(),
    }),
  ),
});
export type FilesWriteResponse = z.infer<typeof filesWriteResponseSchema>;

/** `POST /v1/account/rotate` 之后旧 `authToken` **立即失效** —— 客户端要能给明确文案（§1.5 代价 2）。 */
export const authErrorSchema = z.object({
  error: z.string(),
  /** `rotated` = 「此设备的密钥已被轮换，请导入新密钥」（与含糊的「登录失效」区分开）。 */
  code: z.enum(["unauthorized", "rotated", "disabled", "not-found", "conflict", "quota", "bad-request", "too-many"]),
});
export type AuthError = z.infer<typeof authErrorSchema>;

/* ------------------------------------------------------- 健康检查 / 闸门 */

/**
 * `/v1/health`（公开，无需鉴权）。
 *
 * `webBuildHash` 是**构建时注入的 PWA 产物哈希**：网页端信任的是「服务端当天发给它的那份 JS」，
 * 这是浏览器端 E2EE 的固有边界（§5.6⑤）。报出哈希让在意的人能核对「今天这份 JS 是不是我本地那份」。
 */
export const healthResponseSchema = z.object({
  ok: z.literal(true),
  protocolVersion: z.number().int().positive(),
  /** 服务端能接受的**最低**客户端协议版本（低于它就拒绝同步）。 */
  minSupportedProtocolVersion: z.number().int().positive(),
  webBuildHash: z.string().nullable(),
  couchVersion: z.string().nullable(),
  /** 这台服务器接受哪些登录方式（客户端据此决定显不显示「使用 GitHub 登录」）。 */
  auth: z.object({ password: z.boolean(), github: z.boolean() }),
  /** 谁可以注册：仅限邀请 / 开放 / 关闭。 */
  registration: z.enum(["invite", "open", "closed"]),
  /** 零账号：需要先在 `/admin` 初始化。 */
  setupRequired: z.boolean(),
});
export type HealthResponse = z.infer<typeof healthResponseSchema>;

/**
 * 每库的 `syncinfo` 文档（§3.2）。
 *
 * `protocolVersion` / `cryptoMode` **不匹配就拒绝同步**，而不是「尽力而为」（LiveSync 纪律）。
 */
export const syncInfoSchema = z.object({
  protocolVersion: z.number().int().positive(),
  cryptoMode: cryptoModeSchema,
  createdAt: z.string().min(1),
});
export type SyncInfo = z.infer<typeof syncInfoSchema>;

/* ------------------------------------------------------------ 客户端统计 */

/**
 * `POST /v1/stats`：客户端上报的按天计数（§4.3 `client_stats`）。
 *
 * 笔记本只由 `?nb=` 指定：请求体里**没有** `notebookId`，避免鉴权对象与写入对象
 * 出现两个来源。旧客户端若仍发送该字段，zod 会安全地忽略它。
 *
 * **服务端看不到冲突内容，只有计数** —— 这与红线 2 一致：Node 不参与裁决，
 * 而且 E2EE 下它也只有密文。
 */
export const clientStatsRequestSchema = z.object({
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "day 必须是 YYYY-MM-DD"),
  conflicts: z.number().int().nonnegative(),
  errors: z.number().int().nonnegative(),
  pushes: z.number().int().nonnegative(),
  pulls: z.number().int().nonnegative(),
  deletes: z.number().int().nonnegative(),
});
export type ClientStatsRequest = z.infer<typeof clientStatsRequestSchema>;

/* -------------------------------------------------------------- 管理接口 */

export const adminAccountSummarySchema = z.object({
  accountId: accountIdSchema,
  email: z.string().nullable(),
  displayName: z.string().nullable(),
  loginMethods: loginMethodsSchema,
  status: z.enum(["active", "disabled"]),
  isAdmin: z.boolean(),
  quota: quotaSchema,
  createdAt: z.number().int().nonnegative(),
  lastSeenAt: z.number().int().nonnegative().nullable(),
  /** 参与的笔记本数（拥有的 + 被共享的）。 */
  notebookCount: z.number().int().nonnegative(),
  /** 仍登录着的设备数（已移除的不算）。 */
  deviceCount: z.number().int().nonnegative(),
  /** 这个账号任一设备最近一次同步。 */
  lastSyncAt: z.number().int().nonnegative().nullable(),
});
export type AdminAccountSummary = z.infer<typeof adminAccountSummarySchema>;

export const adminServerInfoSchema = z.object({
  protocolVersion: z.number().int().positive(),
  couchVersion: z.string().nullable(),
  dbCount: z.number().int().nonnegative(),
  totalBytes: z.number().int().nonnegative(),
  accountCount: z.number().int().nonnegative(),
  uptimeSeconds: z.number().nonnegative(),
});
export type AdminServerInfo = z.infer<typeof adminServerInfoSchema>;

/* ---------------------------------------------------------------- 校验器 */

/**
 * 把一个未知值按 schema 解析，失败时抛出**带路径的可读错误**。
 *
 * 服务端与客户端都用它 —— 「永远不要相信线上来的东西」这句话要有统一的落点，
 * 否则每个端点各写一遍 `safeParse` + 拼错误信息，早晚有人忘了处理失败分支。
 */
export function parseContract<T>(schema: z.ZodType<T>, value: unknown, context: string): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const detail = result.error.issues
    .map((issue) => `${issue.path.length ? issue.path.join(".") : "$"}: ${issue.message}`)
    .join("；");
  throw new ContractError(`${context} 的形状不符合契约：${detail}`);
}

/** 契约校验失败（服务端应映射成 400，客户端应视为「服务端版本不对」）。 */
export class ContractError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ContractError";
  }
}

/**
 * 协议版本闸门：不匹配就抛，**不「尽力而为」**。
 *
 * `expected` 是客户端固件里写死的期望值；`actual` 是服务端 `/v1/health` 或库内 `syncinfo`
 * 报出的值。走另一个方向（客户端比服务端新）也要拦 —— 那是「服务端该升级了」。
 */
export function assertProtocolCompatible(actual: number, expected: number = PROTOCOL_VERSION): void {
  if (actual === expected) return;
  throw new ContractError(
    `协议版本不匹配：服务端是 ${actual}，本客户端是 ${expected}。请升级后重试（拒绝以「尽力而为」的方式同步）。`,
  );
}
