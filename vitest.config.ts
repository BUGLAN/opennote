import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    // 单仓好处：一份配置同时覆盖
    // 客户端（`src/`）、两侧共用的纯 TS（`shared/`）与服务端（`server/`）。
    // `shared/` 与 `server/` 都跑在 node 环境（前者是纯函数、后者本来就是 Node 服务）。
    include: ["src/**/*.test.ts", "src/clip-web/**/*.test.ts", "shared/**/*.test.ts", "server/**/*.test.ts", "tests/**/*.test.ts"],
    // 默认的 5 秒太紧：注册、登录、口令这些用例要真的算慢哈希，机器忙时会误报超时。真卡住的照样会失败。
    testTimeout: 30_000,
    setupFiles: ["tests/waitFor.setup.ts"],
    reporters: ["default"],
  },
});
