# harl

[English](README.md) | 简体中文 | [日本語](README.ja.md)

<p>
  <a href="https://github.com/Jannchie/harl/releases/latest"><img src="https://img.shields.io/github/v/release/Jannchie/harl" alt="release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-green" alt="license"></a>
  <a href="https://harl.jannchie.com/u/jannchie?project=harl"><img src="https://harl.jannchie.com/badge/jannchie/tokens.svg?project=harl&amp;range=all&amp;lang=zh-CN" alt="Harness Tokens"></a>
  <a href="https://harl.jannchie.com/u/jannchie?project=harl"><img src="https://harl.jannchie.com/badge/jannchie/cost.svg?project=harl&amp;range=all&amp;lang=zh-CN" alt="Harness 费用"></a>
  <a href="https://harl.jannchie.com/u/jannchie?project=harl"><img src="https://harl.jannchie.com/badge/jannchie/hours.svg?project=harl&amp;range=all&amp;lang=zh-CN" alt="Harness 时长"></a>
</p>

harl 把 AI 编程 agent（Claude Code、Codex、VS Code 的 GitHub Copilot Chat、preferred-harness（pfh）、dsh、Pi）的会话日志归档到本地只追加、按内容寻址的存储中，并提供 Web 仪表盘，用于浏览对话、分析 token 用量、费用与耗时。

各 harness 会轮转、压缩或删除自己的日志；harl 保留每个版本的逐字节副本。每次 capture 只存储未见过的行：520 MiB 的日志目录归档后约 150 MiB，之后每次增量通常只有几 KiB。所有 harness 被归一化为同一种事件流，仪表盘因此可以按相同口径比较。另外可选用 [harl cloud](https://harl.jannchie.com)，把按小时的合计画成徽章和卡片，例如本页中的这些。

## 安装

```sh
# Windows（PowerShell）
irm https://github.com/Jannchie/harl/releases/latest/download/install.ps1 | iex
# macOS / Linux
curl -fsSL https://github.com/Jannchie/harl/releases/latest/download/install.sh | sh
```

安装脚本会校验 sha256，并安装到 `~/.harl/bin`。

## 快速上手

```sh
harl service install    # 登录后自动运行 harl serve，进程退出时自动重启
```

打开 http://127.0.0.1:7461。服务启动时先 capture 已有会话，之后监听会话目录并增量 capture。如需在前台运行，使用 `harl serve --open`。

仪表盘按 git 仓库对会话分组（同一仓库的所有 clone 和 worktree 计为一个项目），并显示每个会话的 tokens、费用、时长、上下文占用和完整对话。年度报告（`/year`）回顾一整年，并能导出成图片分享；报告和图片都不会出现项目名和会话标题。用词页（`/phrases`）统计 AI 或你自己说某个词或短句的次数，按时间和模型列出。

运行中的服务会自动安装新版本。在 `~/.harl/config.toml` 中设置 `[update] auto = false` 可改为仅提示，也可以手动执行 `harl update`。

## 常用命令

```sh
harl capture                 # 对所有会话文件做一次快照
harl status                  # 存储总览与压缩比
harl events <路径片段>        # 以 canonical 事件流（NDJSON）输出一个会话
harl check --all             # 还原每个快照并逐字节校验
harl --help                  # 完整命令列表
```

Web 界面与命令行均支持英文、简体中文和日文。Web 界面跟随浏览器语言，侧栏中可切换；命令行依次读取 `HARL_LANG`、`LC_ALL` / `LANG` 和系统语言。

## 在 Claude Code 等 MCP 客户端里用

harl 是一个 MCP 服务器，agent 可以直接查过去的会话、用量和归档本身。所有工具都只读，数据不出本机。`harl serve`（或开机自启的服务）在跑时：

```sh
claude mcp add --transport http harl http://127.0.0.1:7461/mcp
```

只支持 stdio 的客户端用这个（直接读归档，不需要服务在跑）：

```sh
claude mcp add harl -- harl mcp
```

工具：`list_projects`、`list_sessions`、`search_sessions`、`read_session`、`usage_summary`（tokens、时长和等价 API 费用）、`storage_status`。`search_sessions` 对会话内容做模糊全文搜索。

## 徽章与卡片

harl cloud 只接收按模型和 harness 统计的每小时合计：tokens、费用、会话数、时长，以及编辑工具增删的行数和字符数。提示词、代码、文件路径和仓库地址都不会离开本机。所有数字默认私有，每一项、每个项目都可以单独设为公开或凭链接可见。

```sh
harl cloud login           # 在浏览器中用通行密钥确认一次
harl cloud project add     # 在仓库目录中执行：把该仓库作为单独的项目上传
harl cloud preview         # 显示将要上传的内容，不发送任何数据
```

harl cloud 也是一个远程 MCP 服务器。在 Claude、Claude Code、Cursor 等 MCP 客户端里添加 `https://harl.jannchie.com/mcp`，在浏览器里允许一次，就能在对话里查询用量、修改可见性、生成徽章的 Markdown：

```sh
claude mcp add --transport http harl https://harl.jannchie.com/mcp
```

徽章和卡片在 [harl.jannchie.com/embeds](https://harl.jannchie.com/embeds) 中配置并复制。下面的图是本仓库自身的用量，由 harl 统计：

<p>
  <a href="https://harl.jannchie.com/u/jannchie?project=harl"><img src="https://harl.jannchie.com/card/jannchie/tokens.svg?project=harl&amp;range=all&amp;lang=zh-CN" alt="harl tokens" width="49%"></a>
  <a href="https://harl.jannchie.com/u/jannchie?project=harl"><img src="https://harl.jannchie.com/card/jannchie/cost.svg?project=harl&amp;range=all&amp;lang=zh-CN" alt="harl cost" width="49%"></a>
</p>
<p>
  <a href="https://harl.jannchie.com/u/jannchie?project=harl"><img src="https://harl.jannchie.com/card/jannchie/time.svg?project=harl&amp;range=all&amp;lang=zh-CN" alt="harl time" width="49%"></a>
  <a href="https://harl.jannchie.com/u/jannchie?project=harl"><img src="https://harl.jannchie.com/card/jannchie/sessions.svg?project=harl&amp;range=all&amp;lang=zh-CN" alt="harl sessions" width="49%"></a>
</p>
<p>
  <a href="https://harl.jannchie.com/u/jannchie?project=harl"><img src="https://harl.jannchie.com/card/jannchie/lines.svg?project=harl&amp;range=all&amp;lang=zh-CN" alt="harl lines" width="49%"></a>
  <a href="https://harl.jannchie.com/u/jannchie?project=harl"><img src="https://harl.jannchie.com/card/jannchie/chars.svg?project=harl&amp;range=all&amp;lang=zh-CN" alt="harl chars" width="49%"></a>
</p>
<p>
  <a href="https://harl.jannchie.com/u/jannchie?project=harl"><img src="https://harl.jannchie.com/card/jannchie/trend.svg?project=harl&amp;lang=zh-CN" alt="harl trend" width="49%"></a>
  <a href="https://harl.jannchie.com/u/jannchie?project=harl"><img src="https://harl.jannchie.com/card/jannchie/models.svg?project=harl&amp;range=all&amp;lang=zh-CN" alt="harl models" width="49%"></a>
</p>
<p>
  <a href="https://harl.jannchie.com/u/jannchie?project=harl"><img src="https://harl.jannchie.com/card/jannchie/summary.svg?project=harl&amp;range=all&amp;lang=zh-CN" alt="harl summary"></a>
</p>
<p>
  <a href="https://harl.jannchie.com/u/jannchie?project=harl"><img src="https://harl.jannchie.com/card/jannchie/heatmap.svg?project=harl&amp;lang=zh-CN" alt="harl heatmap"></a>
</p>

卡片种类为 `tokens`、`cost`、`time`、`sessions`、`lines`、`chars`、`summary`、`models`、`trend` 和 `heatmap`；徽章种类为 `tokens`、`cost`、`sessions`、`hours` 和 `model`。地址参数包括 `project`、`range`（`7d`、`30d`、`90d`、`365d`、`all`、某个月或某个 ISO 周）、`lang`，卡片另有 `theme`，徽章另有 `style`。详见 [docs/cloud.md](docs/cloud.md)。

## 多台机器

harl 通过任意 S3 兼容存储（S3、Cloudflare R2、MinIO、B2）或共享目录同步，不需要服务器。每台机器推送自己的数据，运行仪表盘的机器拉取其他机器的数据。在 `~/.harl/config.toml` 中配置远端：

```toml
[remote]
url = "s3://my-bucket/harl"        # 或目录：url = "D:/nas/harl"
pull = true                        # 仅采集的机器设为 false

[remote.options]                   # 交给 object_store；未填写的 aws_* 从同名环境变量读取
aws_endpoint = "https://<account>.r2.cloudflarestorage.com"
aws_region = "auto"
```

仅负责采集的机器执行 `harl service install --agent`：只采集与同步，不启动 Web 界面。双向同步均为增量；`harl sync` 可手动同步一次。

开机自启均为用户级：Windows 通过 HKCU Run 启动无窗口的 `harlw.exe`（日志位于 `~/.harl/logs/harl.log`），macOS 使用 launchd agent，Linux 使用 systemd 用户服务（服务器上无登录会话时需执行一次 `sudo loginctl enable-linger $USER`）。用 `harl service start`、`stop`、`restart`、`status` 控制。

## 从源码构建

```sh
pnpm install && pnpm build:all   # 构建 web/dist，再构建嵌入界面的 release 二进制
pnpm dev                         # Vite 监听 127.0.0.1:7462，将 /api 代理到 127.0.0.1:7461 的 harl serve
pnpm dev:sample                  # 同上，但后端读取生成的样例会话，不读取本机数据
```

存储格式、同步协议、统计口径与 JSON API 见 [docs/architecture.md](docs/architecture.md)；云服务见 [docs/cloud.md](docs/cloud.md)。

## License

MIT。上下文视图衍生自 [dsh-context](https://github.com/bowenliang123/dsh-context)（Apache-2.0），见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
