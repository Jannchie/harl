# 0004 架构约束由脚本和 CI 执行

状态：已采纳（2026-11）

## 背景

模块边界只写在文档里的话，下一次改动（尤其是多个 agent 并行改）很容易把已经拆开的依赖又接回去。
仓库之前只有发版用的 `release.yml`，平时的 push 没有任何自动检查。

## 决定

- `scripts/check-arch.mjs`（零依赖的 node 脚本，`pnpm check`）声明并检查：
  - `harl-core` 和 `harl` 两个 crate 里每个模块允许依赖的同 crate 模块（表里没有的模块、没列的依赖都算违反）；
    `summary` 不许用 `harl_core::store`；除 `main.rs` 外不许用 crate 根上的东西。
  - web 的分层：`locales` ← `i18n` / `api` ← `lib` ← `components` ← `views` ← 入口；`api.ts` 不带界面文案；
    `components/` 下只放 `.vue`，纯 TS 模块放 `lib/`。
  - 只看非测试代码（Rust 文件末尾的 `#[cfg(test)] mod tests` 不算）。
- `.github/workflows/ci.yml`：每次 push / PR 跑 `pnpm check`、web 类型检查与构建、`cargo clippy -D warnings`、`cargo test`
  （含 0003 的口径守护）；另在 Linux / macOS 上 `cargo check`，因为 `service.rs` 等按平台分支的代码在 Windows 上编不到。
- 其余已有的类型级约束继续用：三种语言的文案键集合由 `satisfies typeof zh` 保证一致；`tsconfig` 的 `noUnused*`。

## 后果

- 要加一条依赖，得先改 `check-arch.mjs` 的表：这一步就是"这条依赖该不该有"的评审点。
- 脚本按文本匹配 `crate::x` 和 import 路径，不解析语法：宏里拼出来的路径看不到，够用但不是证明。
- 主检查在 Windows 上跑（开发平台）；Linux / macOS 只保证能编过，测试没在那两个平台跑（任务池里）。
