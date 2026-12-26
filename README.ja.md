# harl

[English](README.md) | [简体中文](README.zh-CN.md) | 日本語

<p>
  <a href="https://github.com/Jannchie/harl/releases/latest"><img src="https://img.shields.io/github/v/release/Jannchie/harl" alt="release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-green" alt="license"></a>
  <a href="https://harl.jannchie.com/u/jannchie?project=harl"><img src="https://harl.jannchie.com/badge/jannchie/tokens.svg?project=harl&amp;range=all&amp;lang=ja" alt="Harness トークン"></a>
  <a href="https://harl.jannchie.com/u/jannchie?project=harl"><img src="https://harl.jannchie.com/badge/jannchie/cost.svg?project=harl&amp;range=all&amp;lang=ja" alt="Harness 費用"></a>
  <a href="https://harl.jannchie.com/u/jannchie?project=harl"><img src="https://harl.jannchie.com/badge/jannchie/hours.svg?project=harl&amp;range=all&amp;lang=ja" alt="Harness 時間"></a>
</p>

harl は AI コーディングエージェント（Claude Code、Codex、VS Code の GitHub Copilot Chat、preferred-harness（pfh）、dsh、Pi）のセッションログを、ローカルの追記専用・コンテンツアドレス方式のストアにアーカイブし、会話の閲覧とトークン使用量・費用・所要時間の分析を行う Web ダッシュボードを提供する。

各ハーネスは自身のログをローテーション、圧縮、削除する。harl はすべてのバージョンをバイト単位で正確に保存する。capture ごとに未保存の行のみを格納するため、520 MiB のログディレクトリはアーカイブ後に約 150 MiB となり、以降の差分は通常数 KiB である。すべてのハーネスは共通のイベントストリームに正規化されるため、ダッシュボード上で同じ基準で比較できる。任意で [harl cloud](https://harl.jannchie.com) を使うと、1 時間ごとの合計をこのページにあるようなバッジとカードにできる。

## インストール

```sh
# Windows（PowerShell）
irm https://github.com/Jannchie/harl/releases/latest/download/install.ps1 | iex
# macOS / Linux
curl -fsSL https://github.com/Jannchie/harl/releases/latest/download/install.sh | sh
```

インストーラは sha256 を検証し、`~/.harl/bin` にインストールする。

## クイックスタート

```sh
harl service install    # ログイン時に harl serve を起動し、終了した場合は再起動する
```

http://127.0.0.1:7461 を開く。サーバーは起動時に既存のセッションを capture し、以降はセッションフォルダを監視して差分を capture する。フォアグラウンドで実行する場合は `harl serve --open` を使う。

ダッシュボードはセッションを git リポジトリ単位でまとめ（同じリポジトリのすべての clone と worktree を一つのプロジェクトとして扱う）、各セッションのトークン、費用、時間、コンテキスト使用量、会話全体を表示する。年間レポート（`/year`）は一年をまとめ、共有用の画像に書き出せる。プロジェクト名とセッションのタイトルは、レポートにも画像にも表示しない。言い回しページ（`/phrases`）は、AI または自分がある語句を使った回数を期間別・モデル別に集計する。

実行中のサーバーは新しいバージョンを自動でインストールする。`~/.harl/config.toml` で `[update] auto = false` を設定すると通知のみになる。手動の場合は `harl update` を実行する。

## 主なコマンド

```sh
harl capture                 # すべてのセッションファイルを一度スナップショット
harl status                  # ストレージの概要と圧縮率
harl events <パスの一部>      # セッションを正規化イベント（NDJSON）として出力
harl check --all             # すべてのスナップショットを復元してバイト単位で検証
harl --help                  # コマンド一覧
```

Web UI と CLI は英語・簡体字中国語・日本語に対応する。Web UI はブラウザの言語に従い、サイドバーで切り替えられる。CLI は `HARL_LANG`、`LC_ALL` / `LANG`、システムの言語の順に参照する。

## Claude Code などの MCP クライアントから使う

harl は MCP サーバーとして動き、エージェントが過去のセッション、使用量、アーカイブそのものを参照できる。ツールはすべて読み取り専用で、データはこのマシンから出ない。`harl serve`（または自動起動のサービス）が動いているとき:

```sh
claude mcp add --transport http harl http://127.0.0.1:7461/mcp
```

stdio にしか対応しないクライアントでは次のようにする（アーカイブを直接読むので、サーバーは不要）:

```sh
claude mcp add harl -- harl mcp
```

ツール: `list_projects`、`list_sessions`、`search_sessions`、`read_session`、`usage_summary`（トークン、時間、API 換算の費用）、`storage_status`。`search_sessions` は会話の内容をあいまい検索します。

## バッジとカード

harl cloud が受け取るのは、モデルとハーネスごとの 1 時間単位の合計（トークン、費用、セッション数、時間、編集ツールが追加・削除した行数と文字数）のみである。プロンプト、コード、ファイルパス、リポジトリのアドレスはマシンの外に出ない。すべての数値は初期状態で非公開であり、項目ごと・プロジェクトごとに公開またはリンク限定公開に変更できる。

```sh
harl cloud login           # ブラウザでパスキーにより一度確認する
harl cloud project add     # リポジトリ内で実行：そのリポジトリを個別のプロジェクトとしてアップロードする
harl cloud preview         # アップロードされる内容を表示する（何も送信しない）
```

harl cloud はリモート MCP サーバーでもある。Claude、Claude Code、Cursor などの MCP クライアントに `https://harl.jannchie.com/mcp` を追加し、ブラウザで一度許可すれば、チャットから使用量の確認、公開範囲の変更、バッジの Markdown 生成ができる：

```sh
claude mcp add --transport http harl https://harl.jannchie.com/mcp
```

バッジとカードは [harl.jannchie.com/embeds](https://harl.jannchie.com/embeds) で設定してコピーする。以下はこのリポジトリ自身の使用量を harl で集計したものである：

<p>
  <a href="https://harl.jannchie.com/u/jannchie?project=harl"><img src="https://harl.jannchie.com/card/jannchie/tokens.svg?project=harl&amp;range=all&amp;lang=ja" alt="harl tokens" width="49%"></a>
  <a href="https://harl.jannchie.com/u/jannchie?project=harl"><img src="https://harl.jannchie.com/card/jannchie/cost.svg?project=harl&amp;range=all&amp;lang=ja" alt="harl cost" width="49%"></a>
</p>
<p>
  <a href="https://harl.jannchie.com/u/jannchie?project=harl"><img src="https://harl.jannchie.com/card/jannchie/time.svg?project=harl&amp;range=all&amp;lang=ja" alt="harl time" width="49%"></a>
  <a href="https://harl.jannchie.com/u/jannchie?project=harl"><img src="https://harl.jannchie.com/card/jannchie/sessions.svg?project=harl&amp;range=all&amp;lang=ja" alt="harl sessions" width="49%"></a>
</p>
<p>
  <a href="https://harl.jannchie.com/u/jannchie?project=harl"><img src="https://harl.jannchie.com/card/jannchie/lines.svg?project=harl&amp;range=all&amp;lang=ja" alt="harl lines" width="49%"></a>
  <a href="https://harl.jannchie.com/u/jannchie?project=harl"><img src="https://harl.jannchie.com/card/jannchie/chars.svg?project=harl&amp;range=all&amp;lang=ja" alt="harl chars" width="49%"></a>
</p>
<p>
  <a href="https://harl.jannchie.com/u/jannchie?project=harl"><img src="https://harl.jannchie.com/card/jannchie/trend.svg?project=harl&amp;lang=ja" alt="harl trend" width="49%"></a>
  <a href="https://harl.jannchie.com/u/jannchie?project=harl"><img src="https://harl.jannchie.com/card/jannchie/models.svg?project=harl&amp;range=all&amp;lang=ja" alt="harl models" width="49%"></a>
</p>
<p>
  <a href="https://harl.jannchie.com/u/jannchie?project=harl"><img src="https://harl.jannchie.com/card/jannchie/summary.svg?project=harl&amp;range=all&amp;lang=ja" alt="harl summary"></a>
</p>
<p>
  <a href="https://harl.jannchie.com/u/jannchie?project=harl"><img src="https://harl.jannchie.com/card/jannchie/heatmap.svg?project=harl&amp;lang=ja" alt="harl heatmap"></a>
</p>

カードの種類は `tokens`、`cost`、`time`、`sessions`、`lines`、`chars`、`summary`、`models`、`trend`、`heatmap`、バッジの種類は `tokens`、`cost`、`sessions`、`hours`、`model` である。URL には `project`、`range`（`7d`、`30d`、`90d`、`365d`、`all`、月、ISO 週）、`lang` を指定でき、カードは `theme`、バッジは `style` も指定できる。詳細は [docs/cloud.md](docs/cloud.md) を参照。

## 複数マシン

harl は S3 互換ストレージ（S3、Cloudflare R2、MinIO、B2）または共有フォルダを介して同期し、サーバーを必要としない。各マシンは自身のデータを push し、ダッシュボードを実行するマシンが他のマシンのデータを pull する。リモートは `~/.harl/config.toml` で設定する：

```toml
[remote]
url = "s3://my-bucket/harl"        # フォルダの場合：url = "D:/nas/harl"
pull = true                        # 収集専用のマシンでは false

[remote.options]                   # object_store に渡される。未設定の aws_* は同名の環境変数から読む
aws_endpoint = "https://<account>.r2.cloudflarestorage.com"
aws_region = "auto"
```

収集専用のマシンでは `harl service install --agent` を実行する。Web UI を起動せず、収集と同期のみを行う。同期は双方向とも差分で行われ、`harl sync` で手動実行もできる。

自動起動はユーザー単位で設定される。Windows は HKCU Run からウィンドウなしの `harlw.exe` を起動し（ログは `~/.harl/logs/harl.log`）、macOS は launchd agent、Linux は systemd ユーザーサービスを使う（ログインセッションのないサーバーでは `sudo loginctl enable-linger $USER` を一度実行する）。`harl service start`、`stop`、`restart`、`status` で操作する。

## ソースからビルド

```sh
pnpm install && pnpm build:all   # web/dist をビルドし、UI を埋め込んだ release バイナリをビルド
pnpm dev                         # Vite（127.0.0.1:7462）が /api を 127.0.0.1:7461 の harl serve にプロキシ
pnpm dev:sample                  # 同じ構成で、自分のデータではなく生成したサンプルセッションを使う
```

ストレージ形式、同期プロトコル、統計の算出方法、JSON API は [docs/architecture.md](docs/architecture.md)、クラウドサービスは [docs/cloud.md](docs/cloud.md) を参照。

## ライセンス

MIT。コンテキストビューは [dsh-context](https://github.com/bowenliang123/dsh-context)（Apache-2.0）から派生している。[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) を参照。
