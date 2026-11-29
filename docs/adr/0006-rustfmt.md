# 0006 Rust 代码由 rustfmt 排版

状态：已采纳（2026-11）

## 背景

仓库一直没有 `rustfmt.toml`，代码是手排的：默认配置下 `cargo fmt --check` 有五百多处差异。
没有机器定的格式，多人（多个 agent）并行改同一个文件时，排版差异会混进每一个 diff。

## 决定

- 根目录 `rustfmt.toml`：`max_width = 120`、`use_small_heuristics = "Max"`、`style_edition = "2024"`。
  前两项是照原有写法挑的（行本来就宽，能放一行的调用和结构体都放在一行），在几种组合里和现状差得最少的一档；
  `style_edition` 写死，免得工具链升级换了默认排法。
- 一次性格式化全部文件（`e83152e`，只有排版变化），这个提交记在 `.git-blame-ignore-revs` 里。
- CI 跑 `cargo fmt --all --check`。

## 后果

- 注释不归 rustfmt 管（折行注释的选项还不稳定），长注释行照旧。
- web 一侧没有格式化工具，这条决定不涉及它。
