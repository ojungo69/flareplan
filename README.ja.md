# <img src="plugin/assets/logo.svg" width="40" height="40" align="absmiddle" alt=""> FlarePlan

[English](README.md) · [日本語](README.ja.md) · [リリース](https://github.com/ojungo69/flareplan/releases) · [Apache 2.0](LICENSE)

> [!IMPORTANT]
> **FlarePlanは2026年12月24日に終了しました。これからは、Cloudflare公式の道具を使ってください。** FlarePlanの更新と修正は、セキュリティの修正も含めて、もう行いません。この枠より下は、v0.10.1を公開した時の説明です。
>
> Cloudflareの製品を選ぶには、エージェントに[Cloudflare公式のスキルと文書検索](https://developers.cloudflare.com/agent-setup/)を入れてください。最後の試験では、FlarePlanを入れず、この公式の道具を入れたClaude Opus 5.6とSonnet 5.6に、架空のプロジェクト1つの25の用事を、それぞれ一行だけで頼みました。100回中98回で、最適な製品を使うか、より良い製品や選んだものの限界を伝えるか、聞き返しました。Codexは25回中19回でした。先に製品を調べるよう`AGENTS.md`に1文を足すと、18の用事で14回から18回に増えました。小さなモデルは、この試験に入れていません。[測った結果と限界](https://github.com/ojungo69/flareplan/blob/98a2be2a98345601c22837ddf1126e19009e399f/docs/evidence.md)（英語）
>
> このプロジェクトで分かった3つの習慣は、プログラムがなくても続けられます。
>
> - 選択を左右する事実を、プロジェクトのREADMEに書く。だれが使うか、どれだけの量か、どれだけ速くか、いくらまでか。
> - 人が見ていない所で動く仕事は、失敗した時と動かなかった時の両方が人に届いて、初めて完成とする。
> - 昔の判断の理由を、月に1度ほど点検する。[この手順](https://github.com/ojungo69/flareplan/blob/98a2be2a98345601c22837ddf1126e19009e399f/plugin/skills/flareplan/SKILL.md)（英語）で`AGENTS.md`に[短い文章](https://github.com/ojungo69/flareplan/blob/98a2be2a98345601c22837ddf1126e19009e399f/plugin/skills/flareplan/paragraph.ja.md)を入れると、エージェントが点検を申し出ます。ほぼ同じ文を架空のプロジェクトで試験しましたが、公開版には入っていません。

[![CI](https://github.com/ojungo69/flareplan/actions/workflows/ci.yml/badge.svg)](https://github.com/ojungo69/flareplan/actions/workflows/ci.yml) [![公式情報の取得状況](https://github.com/ojungo69/flareplan/actions/workflows/product-index.yml/badge.svg)](https://github.com/ojungo69/flareplan/actions/workflows/product-index.yml)

**いつもの構成から漏れるCloudflareの選択肢を見つける。** FlarePlanは、今の構成をどこまで残せるか、新しい製品を組み合わせると何が変わるかを比較するOSSです。プロジェクトの要件と契約プランを、公式資料や新しい発表と照らし合わせます。

**Codex、Claude Code、Grok Build、Antigravity、Oh My Pi（OMP）** のプラグイン、ローカルMCP、CLIとして利用できます。Cloudflareの公式ツールと併用できる独立したプロジェクトです。

> AIアシスタントに今日のWeb情報と社内マニュアルの両方を検索させたい。AI Gatewayは導入済み。本番で使えるのは一般提供済みのサービスだけ。どこまで実現できる？

| やりたいこと | 比較で分かること |
| --- | --- |
| 最新の公開情報を検索 | [Web Search API](https://developers.cloudflare.com/web-search/how-to-use/)は既存のAI Gatewayを使えます。ただし、確認時点では[ベータ](https://developers.cloudflare.com/web-search/)のため、一般提供のみという条件に合いません。 |
| 社内資料を検索 | [AI Search](https://developers.cloudflare.com/ai-search/)を別の候補として検討します。対象資料と閲覧権限の確認が必要です。 |
| 採用を決める | AI Gateway単独では検索結果を取得できません。2つの検索を分けて比較すると、公開Web検索に残る本番導入の制約が分かります。 |

## プラグインを追加する

macOSまたはLinux（glibc）で、使っているエージェントのコマンドを**1つだけ**実行します。
Gitとインターネット接続が必要です。Node.jsの事前インストール、Cloudflareへのログイン、MCPの個別設定は不要です。
[配布元とコード](https://github.com/ojungo69/flareplan/tree/v0.10.1/plugin)を確認してください。Grokのコマンドは信頼の承認を含みます。
導入済みの場合は、先に[旧版やローカル版からの切り替え](docs/mcp-clients.md#switch-installations)を確認してください。

**Codex**

```sh
codex plugin marketplace add ojungo69/flareplan@v0.10.1 && codex plugin add flareplan@flareplan
```

**Claude Code**

```sh
claude plugin install flareplan --marketplace 'https://github.com/ojungo69/flareplan.git#v0.10.1'
```

**Grok Build**

```sh
grok plugin install 'ojungo69/flareplan@v0.10.1#plugin' --trust
```

**Antigravity CLI**

```sh
agy plugin install https://github.com/ojungo69/flareplan/tree/v0.10.1/plugin
```

**Oh My Pi（OMP）**

```sh
omp plugin marketplace add https://raw.githubusercontent.com/ojungo69/flareplan/v0.10.1/.omp-plugin/marketplace.json && omp plugin install flareplan@flareplan
```

新しいセッションを開き、上の例に「**FlarePlanで調べて**」を添えて依頼してください。
利用中の製品と分かっているプランを伝えると、新しい発表も含めて比較できます。
OMPでスキルだけが見えるときは、接続完了後に `/mcp test flareplan:flareplan` で確認できます。

初回はGitHubとnodejs.orgからサーバーと専用のNode.jsを自動取得します。合計約57〜62 MBです。
プラグインに記録したSHA-256と照合し、2回目からはほかのエージェントでも再利用します。
既定ではプロジェクトもアカウントも読みません。[対応環境・キャッシュ・更新](docs/mcp-clients.md#add-the-plugin)

## プロジェクトを指定する場合とCLIを使う場合

ほかのMCPクライアントで公開情報を調べるには、Node.js 22.18以降で[単体のMCPサーバー](docs/mcp-clients.md#standalone-mcp-server)を使えます。
[GitHubリリース](https://github.com/ojungo69/flareplan/releases/tag/v0.10.1)の `flareplan-0.10.1.mjs` を `SHA256SUMS` で照合してから登録します。
CLIや特定のプロジェクトの読み取りには、[ソース版](docs/mcp-clients.md#install-from-a-source-tag)を使います。

<details>
<summary><strong>ソース版を準備して、同じ例をターミナルで試す</strong></summary>

Node.js 22.18以降とpnpm 12.28.0を使います。最後のコマンドは同梱の資料で比較します。プロジェクトの指定もAPIキーも不要です。

```sh
git clone --depth 1 --branch v0.10.1 https://github.com/ojungo69/flareplan.git
cd flareplan
pnpm install --frozen-lockfile
node src/cli.ts recommend \
  --query "公開ウェブを検索し、社内の非公開資料も検索したい。" \
  --roles "live web search,managed retrieval" --current ai-gateway \
  --ga-only --offline --allow-needs --lang ja
```

`needs_input` は確認事項が残っている状態です。`--allow-needs` はその表示を維持して正常終了させます。最新の公開情報を調べるには `--offline` を `--archive` に置き換えてください。`--json` を付けると、引用、比較理由、候補ごとに残る確認事項も読めます。

</details>

<details>
<summary><strong>ローカルのプラグインを準備して登録する</strong></summary>

[ソース版の準備](docs/mcp-clients.md#install-from-a-source-tag)を `pnpm install --frozen-lockfile` まで実行し、同じフォルダで次のどちらかを選びます。
生成先がすでにある場合は、`PLUGIN_PACKAGE` に `.local-plugins-` から始まる新しいフォルダ名を指定します。

**公開情報のみ**

```sh
PLUGIN_PACKAGE="$PWD/.local-plugins"
node plugin/prepare.mjs "$PLUGIN_PACKAGE"
```

**依頼したときだけ、指定したプロジェクトも読み取る**

パスは信頼できる対象プロジェクトの絶対パスに変えてください。

```sh
PLUGIN_PACKAGE="$PWD/.local-plugins-advice"
node plugin/prepare.mjs "$PLUGIN_PACKAGE" --advice-repo /absolute/path/to/project
```

どちらも使えるツールは3つです。プロジェクトの書き換え、対象コードの実行、アカウントへの接続はできません。

導入済みの場合は、先に[切り替え手順](docs/mcp-clients.md#switch-installations)を確認してください。
同じターミナルで使うクライアントの行を実行すると、`PLUGIN_PACKAGE` に指定したプラグインが登録されます。その後、新しいセッションを開いてください。

| クライアント | プラグインの登録 |
| --- | --- |
| Codex CLI | `codex plugin marketplace add "$PLUGIN_PACKAGE"` の後に `codex plugin add flareplan@flareplan` |
| Claude Code | `claude plugin marketplace add "$PLUGIN_PACKAGE"` の後に `claude plugin install flareplan@flareplan` |
| Grok Build | `grok plugin install "$PLUGIN_PACKAGE/plugin" --trust` |
| Antigravity CLI | `agy plugin install "$PLUGIN_PACKAGE/plugin"` |
| Oh My Pi | `omp plugin marketplace add "$PLUGIN_PACKAGE" && omp plugin install flareplan@flareplan` |

Grokのコマンドは生成先を信頼済みとして登録します。ソースとNode.jsは移動せず、ローカルのパスが入った生成物は非公開にしてください。[クライアントごとの設定、更新と任意のフック](docs/mcp-clients.md)

</details>

## 要件からサービスを探す

エージェントへの依頼例です。

> 要望を役割に分けて、今ある構成を生かす案と新しい選択肢を比較して。役割ごとに、ほかの部分を変えずに置き換えられるか、公式ブログと変更履歴に新しい発表があるかを調べて。自分のプランでの制限、出典、採用を見送る条件も教えて。

初期設定では公開情報を調べます。既存のプロジェクトも調べるには、上の読み取り専用の設定を使い、Workersのプランとゾーンのプランを分けて伝えてください。公式の対応表だけでは、実際の契約状況や残りの利用枠までは分かりません。

**「K2の最新情報は？」** のように、製品名だけ分かっていれば新機能の名前を知らなくても調べられます。[5つの質問で旧版と比較した結果](docs/eval/product-coverage.md#short-product-names-in-update-requests)

オンラインでは[開発者向けの索引](https://developers.cloudflare.com/directory/)、[販売製品](https://www.cloudflare.com/products/)、[公式ブログ](https://blog.cloudflare.com/)、[変更履歴](https://developers.cloudflare.com/changelog/)、[Wranglerのリリース](https://github.com/cloudflare/workers-sdk/blob/main/packages/wrangler/CHANGELOG.md)を調べます。新しい掲載項目はFlarePlanの次のリリースを待たずに検索できます。発表をきっかけに候補を調べ、採用の可否は別に確認します。一度に読める範囲には限りがあり、調べきれない部分も表示します。

2026年12月13日（UTC）の点検では、文書149項目と販売68項目を合わせた**217の掲載ID**のうち、213件から直接引用でき、4件は関連資料のみでした。全217件に日英の検索語を用意しています。機能と根拠を結び付けた同梱カタログは**34製品・52機能**です。契約条件は別途**33製品**を整理し、公式の連携例12件を含めて113ページの引用177件を照合しました。それ以外も、プロジェクトで引用を登録し、人が確認した `project-*` の機能に結び付けられます。[調査結果](docs/eval/product-coverage.md)・[公式情報の取得状況](https://github.com/ojungo69/flareplan/actions/workflows/product-index.yml)

<details>
<summary><strong>構成例、CLIでの比較、情報源と取得範囲</strong></summary>

> コーディングエージェントごとに隔離した Linux 環境でビルドしたい。作業の履歴は Git に残したい。今は Workers Free。何を残し、何を足せばよい？ 最近のサービスも調べて。

この場合は、一時的な [Sandbox](https://developers.cloudflare.com/sandbox/) で既存リポジトリを使う案と、[Artifacts](https://developers.cloudflare.com/artifacts/) に Git の履歴を残す案を比べます。コンテナでの実行には Workers Paid が必要です。生成した短い JavaScript の実行に絞れるなら、[Dynamic Workers](https://developers.cloudflare.com/dynamic-workers/) も検討できます。採用条件、増える負担、追加を見送る理由を案ごとに確認できます。

[Sandboxes と Containers は一般提供済み](https://developers.cloudflare.com/changelog/post/2026-04-13-containers-sandbox-ga/)です。ただし、Sandbox コンテナが使う[スケジューリング方式は公開ベータ](https://developers.cloudflare.com/sandbox/#containers)です。一般提供済みの機能だけを使いたい場合は、この依存関係が判断を左右します。[Artifacts との公式連携例](https://developers.cloudflare.com/artifacts/examples/sandbox-sdk-artifacts/)で、Git の使い方も確認できます。

[ソース版](docs/mcp-clients.md#install-from-a-source-tag)のフォルダで実行します。最初の行で、このターミナルから `flareplan` を呼び出せるようになります。

```sh
export PATH="$PWD/plugin/scripts:$PATH"
flareplan recommend --query "コーディングエージェントを隔離したシェルでビルドし、Gitリポジトリを保持したい" --workers-plan free --current workers --archive --allow-needs --json
flareplan products search --query "二重予約を防ぐ" --json
flareplan products compare kv d1 durable-objects --query "二重予約を防ぐ" --verify --json
flareplan products search --query "packfiles" --updates --json
flareplan products search --query "control plane" --archive --json
```

`--verify` は、候補の機能や制約の根拠にした引用を公式ページで再確認します。成立条件、鮮度（`freshness`）、人の確認待ち（`needs_review`）をそれぞれ確認してください。引用が現在も有効でも、自分の契約や実装で使えるかは別途確認が必要です。

候補が少ないときは、やりたいことを短い英語でもう一度検索してください。たとえば「一括リダイレクト」や `Bulk Redirects` から
[Rules](https://developers.cloudflare.com/rules/url-forwarding/) を見つけ、一覧を登録する方法と条件で転送する方法を比較できます。
[日英の公開例28件](docs/eval/product-coverage.md#shortlist-quality)のうち、想定した製品が上位5件に入ったのは元の質問で21件、
短い英語の検索も併用すると25件でした。見落とした1件を改善に使った後の再測定です。

### 自分のプロジェクトとプランで比較する

エージェントからは `flareplan_recommend` に目的と分かっている契約、利用中の製品 ID を渡します。通常の製品検索とは別に、公式ブログ本文や更新履歴からも代替案を探します。発表日が新しくても、利用条件が確認できるまでは調査候補です。

```json
{
  "query": "保存済みの原本を配信時にリサイズしてサムネイルを作りたい",
  "workers_plan": "free",
  "current_products": ["workers", "r2"],
  "roles": ["object storage", "image transformation"],
  "archive": true
}
```

複数の要望がある場合は、原文に加えて、必須の役割を最大4件まで `roles` に渡します。製品名を入れず、短い技術用語で表すのがコツです。各役割について、新規掲載を含む全製品と公式の発表を別々に探します。製品一覧への掲載前でも、ブログなどに一致する内容があれば調査候補に残ります。`emerging.leads` の `role_indexes` は、見出しや抜粋と一致した役割の番号（0始まり）です。うち、指定した技術用語が直接見つかった役割は `direct_role_indexes` にも表示します。関連語や翻訳から見つけた候補も残ります。採用前に提供条件と連携方法を確認してください。CLI は `--roles "object storage,image transformation"` のように指定します。

この例では、[R2 の原本を配信時に変換する案](https://developers.cloudflare.com/images/optimization/binding/)と、決まったサイズを事前に生成する案を比べます。[保存前に変換したい場合](https://developers.cloudflare.com/images/tutorials/optimize-user-uploaded-image/)は処理の順序が変わります。変換パターン数と Images 固有の契約条件を確認します。保存だけが目的なら R2 をそのまま使う案が残ります。

### 定番の構成に偏らずに比較する

エージェントには「今の構成を最小限変える案と、最近の発表から見つけた案を比較して」と依頼できます。
「今の KV の読み取りを SQL に移す利点はある？」という相談なら、KV を残す案と D1 の根拠を比べます。比較だけに使った機能は `comparison_only_capabilities` に表示します。実際に SQL が必要な場合は、その処理を別の要件として伝えてください。

たとえば、決まった注文処理を承認後に再開するなら Workflows が候補です。利用企業ごとに異なる JavaScript を実行時に読み込む必要もあれば、[Dynamic Workers と Workflows の連携](https://developers.cloudflare.com/dynamic-workers/usage/dynamic-workflows/)を調べます。処理が固定なら、コードを動的に読み込んで管理する負担を増やす理由はありません。

各案で機能の根拠に結び付く役割は `mapped_role_indexes`、残りは `unmapped_role_indexes` で確認できます。たとえば再試行を Queues で扱えても、画面の描画まで必要なら [Browser Run との連携例](https://developers.cloudflare.com/queues/tutorials/web-crawler-with-browser-run/)を確認します。`role_comparisons` には、別の候補を調べるときに何を残すか、どの掲載情報や発表を確認するかが並びます。[比較結果の読み方](docs/mcp-clients.md#compare-a-change-to-one-job)

対象を固定した MCP では `"project": true` を加えるか、記録済みの要件 ID を `requirement` に渡します。CLI は `--project --repo /absolute/path/to/project` を指定します。静的な調査は初期化前でも可能です。[プラン・利用中の製品・使用量を保存する方法](docs/mcp-clients.md#read-only-project-advice)もあります。指定のないプランは不明のまま扱います。

現状の `baseline`、構成案の `options`、最近の発表や新規掲載をまとめた `emerging` を見比べてください。各製品の役割、未確認の要件、プラン変更、追加購入、試用段階を別々に表示します。一部の環境だけで検出した製品は `check_existing` に残します。構成案が空なら、製品候補と公式ツールで不足点を調べます。最終判断はエージェントと利用者が行います。

確認事項が残る場合、通常の終了コードは4です。`--allow-needs` は確認事項と状態を残して終了コードを0にします。

### 情報源と限界

[発表から比較に進む手順](docs/mcp-clients.md#follow-a-launch-into-a-comparison)では、新機能で置き換えられそうな処理、残す製品、確認すべき条件を調べられます。判断を保存済みなら、`flareplan changes --updates --json` で、以前は見送った選択肢の発表も探せます。取得日とは別に、調べた記事の公開日の範囲が分かります。

| 知りたいこと | 調べる範囲 |
| --- | --- |
| 比較できる製品は何か | オンライン検索のたびに開発者向け Directory、文書索引、販売製品一覧を読みます。新しい掲載項目は次のリリース前でも候補に入ります。`--offline` は取得日付きの同梱索引を使います。 |
| 最近何が発表されたか | `--updates` は公式ブログの RSS、Developer Changelog の先頭ページ、Wrangler の直近最大500リリースを調べます。ブログは1記事につき表示本文の先頭最大16,000文字まで検索します。検索語の照合はローカルで行います。 |
| RSS から外れた発表もあるか | `--archive` は公式ブログの英語版記事を載せたサイトマップ、件数を限って選んだ記事ページ、Developer Changelog の先頭4ページを調べます。読めた件数と上限が結果に付きます。未読の本文だけにある情報は検索から漏れる可能性があります。 |
| このプロジェクトに合うか | 公式資料からの引用を根拠に、機能・制限・提供段階・価格を個別に確かめます。掲載や発表だけでは裏付けが足りない場合、確認が必要な点が残ります。 |

発表の検索語は記事の原文に照合します。日本語で製品を選ぶときも、発表を探す際は英語の製品名や機能名を使えます。

1つの情報源で5件を超えて一致したら、その情報源の `next_offset` を `--publication-offset` に渡すと続きを表示できます。別の記事群も調べるには、Blog の `archive.next_page` を `--archive --archive-page` に続けて指定し、表示位置を0に戻します。毎回公式サイトを読み直すため、途中で掲載や更新があれば順序が変わります。

実例では、RSS の20件すべての見出し・概要に含まれない `packfiles` で、12月10日の Git ストレージの記事を本文から見つけました。`control plane` のアーカイブ検索では、RSS から外れた10月の D1 の記事も返りました。[Git ストレージの記事](https://blog.cloudflare.com/scaling-artifacts-to-40-million-repos/)・[D1 の記事](https://blog.cloudflare.com/d1-control-plane/)

公式ブログや Changelog の日付付き記事は、Cloudflare がいつ何を発表したかの一次資料になります。製品の制限やプロジェクトで使えるかどうかは、その条件に合う根拠で確かめます。

</details>

## 公式ツールとどう使い分けるか

[Cloudflare 公式スキル](https://github.com/cloudflare/skills/tree/main/skills/cloudflare)は製品の扱い方、[公式の Docs MCP](https://developers.cloudflare.com/agents/model-context-protocol/cloudflare/servers-for-cloudflare/)は現行仕様の確認に使えます。公式 CLI で操作の有無を調べ、許可があればアカウントの実際の設定も確認できます。FlarePlan は、要望・既存構成・契約条件と最新の発表を照らし合わせ、見送った候補と理由も記録します。

たとえば、二重予約を防ぐために D1 への条件付き書き込みを採用し、KV 単独の案を見送ったとします。見送った根拠の引用が消えたら、`changes --refresh-sources` で当時の理由をたどれます。[予約の検証例](https://github.com/ojungo69/flareplan/blob/main/evals/dev/10-rejection-reason-changed/case.yaml)

<details>
<summary><strong>根拠の記録と判断の前提を確認する方法</strong></summary>

公開情報だけを調べる設定と、指定したプロジェクトを読み取れる設定があります。要件の記録と再検証には CLI か、[対象プロジェクトを `--repo` で指定した MCP](docs/mcp-clients.md#search-and-compare-products) を使います。

プロジェクトでは、`start` で要件を記録し、`discover` で候補を比較し、`review` で選んだ構成と根拠を残します。たとえば「標準の Git クライアントで複製できるリポジトリが必要」という要件なら、製品名を指定しなくても Cloudflare Artifacts が候補になります。対応する Git 操作と GA の発表にはそれぞれ別の根拠があります。

特定の引用を `sources add` で登録し、確認した人が端末で `catalog link <slug> --capability <id> --fact <SF-id>` を実行すると、プロジェクト固有の能力の根拠にできます。選んだ製品が必須能力を満たす最後の根拠を失うと、`check` と `next` に再確認が出ます。[判定ルールと根拠](https://github.com/ojungo69/flareplan/blob/main/docs/rules.md)

## 正直さの決まり

これが製品の中心です。開発用のケースとミューテーション試験が、これを確かめます。

- どの結果にも 4 つの軸があり、1 つの判定にまとめません: 状態（pass、fail、unknown、not_applicable）、根拠の鮮度（current、stale、conflict、unavailable）、出所（documented、observed、inferred、tested）、重さ。
- `unknown` は pass ではありません。どの unknown にも、それを解決する Action が付きます。
- 拒否された（403）一覧や途中で止まった一覧を、「無い」ことの証拠にしません。
- 7 日より古いアカウントの一覧を、いまのアカウントの中身の証拠にしません。それに頼る結果は、`inspect --account` で取り直すまで `unknown` です。
- 静的な型だけでは pass にしません。推測の規則が pass になるのは、出所が `tested` のとき（登録したテストが通り、陰性対照が落ちたとき）だけです。
- 文書のページ、アカウントの資源名、設定の文字列から来た文は、必ず `untrusted[]` に載せ（1 件 300 字まで）、Action には入れません（`attest` の `--allow-remote` の Action も、テストが触れるバインディングの名前ではなく、FlarePlan が作った印を渡します）。結果がその文を必要とする所（事実の引用など）ではデータとして持ちます。そこにある指示には従いません。
- アカウントは `cf` CLI 経由でだけ読みます: 許可リストにある読み取りの操作だけを、空の作業フォルダーと最小の環境変数で実行します。アカウントはハッシュで保存し、生の ID は非公開のファイル（モード 0600）にだけ置きます。
- プロジェクトのコードと設定は解析するだけで、実行しません。

### 既知の限界

- Worker の環境全体を別ファイルの関数に渡した場合、どのバインディングを使うか追えなければ未確認として報告します。動的な呼び出しや実行時に生成するコードには見落としがありえます。
- D1 の条件付き更新にトリガーが干渉しうる場合は、対策済みと判定しません。トリガー本体の実行結果は推測しません。
- テストは外部パッケージや直接の通信で実サービスに接続できます。実行の了承前にテストと実行器の内容を確認してください。プロセスの隔離や任意のファイル読み取りの監視は行いません。
- よく使われる形式の認証情報やホームディレクトリのパスは、改行などで分割された場合も隠します。独自形式の値や特殊な表記は残る可能性があるため、共有前に出力を確認してください。

</details>

<details>
<summary><strong>プロジェクトをレビューして結果を読む</strong></summary>

## はじめ方

FlarePlanの[ソース版](docs/mcp-clients.md#install-from-a-source-tag)のフォルダで `export PATH="$PWD/plugin/scripts:$PATH"` を実行し、同じターミナルでレビュー対象のリポジトリの最上位に移動します。

```sh
flareplan init --json
flareplan start "Two customers must never both get the same booking slot" --json
flareplan req answer REQ-… Q-priority --value must --json    # start の Action が質問する。これは人が答える
flareplan req answer REQ-… Q-capabilities --value single-winner,atomic-conditional-write --json
flareplan req link REQ-… --code 'kv.read-then-write:src/booking.ts#claimSlot' --json   # link_code の Action がキーの候補を示す
flareplan check --json
flareplan inspect --account --json        # 任意: cf でアカウントを読み取りだけで一覧にする
```

答えると、続きの質問が開くことがあります（この要件では、枠の決め方、正となるデータの置き場、ほかの書き手）。`start` と `req` が返す `ask_user` の Action に、すべて答えてください。`inspect --account` には、アカウントにサインインした `cf` が要ります。無ければ、スナップショットを取る Action が残り、アカウントの確かめは `unknown` のままです。

`flareplan help` でコマンドの一覧、`flareplan <command> --help` で 1 つのコマンドの使い方を表示します。

ビルドが `dist/` に Wrangler の設定を書く場合や、設定が 2 つ以上ある場合、`check` はどれを読むかを尋ねます。`.flareplan/flareplan.yaml` に、たとえば `config: wrangler.jsonc` と書いて指定します。秘密に見える普通の `var` を、人が秘密ではないと答えたときも、ここに `plain_vars: [default.API_TOKEN]` と書きます。Queues の問いへの人の答えは、`queue_answers` に、環境とキューの名前を鍵にして、たとえば `default.booking-notices: accept-loss` と書きます。

`check` の Action に `config_dynamic_unread` が出たときは、結果の `scope` に読めなかった設定箇所があります。その設定をリテラルで書くか、同じデプロイに使う解決済みの設定を指定して、`flareplan check` をもう一度実行します。

判断して記録する:

```sh
flareplan discover REQ-… --updates --json
flareplan proposal new REQ-… --key booking-write-path --json      # 雛形の TODO をすべて埋める
flareplan review .flareplan/inputs/proposals/booking-write-path.json --json   # 判断を記録し、ADR を書く
flareplan next --for REQ-… --json                                  # 証明の義務のテストの雛形
# 雛形を埋める。提案の selected の案の "obligations" に足し（key、level、statement、test.runner、test.file、
# negative_control）、decision.existing と decision.expect_revision に review が出した判断の ID と revision を書いて、
# もう一度 review する。これで attest が走らせる OBL-… が記録される
flareplan review --packet DEC-… --json                            # エージェントの意味のレビュー（参照を確かめる）
flareplan attest OBL-… --json                                      # 登録したテストと陰性対照を走らせる
```

`attest` が走らせるのは、人が `$FLAREPLAN_HOME` の `config.json` の `runners` に書いたテストの実行器（起動するコマンドを、引数の配列で）だけです。無ければ、`attest` は人に尋ねます。

`attest` は、テストが触れうるものを Wrangler の設定から見つけます: remote のバインディング、remote かもしれないもの、FlarePlan の知らない鍵、そしてレベル 2 とレベル 3 の義務（そのテストは `cf`、`wrangler`、`fetch` から本物の資源に届きうる）。こうした試験は、`--allow-remote` を付けたときだけ走ります。レベル 1 の試験が、バインディングを通さずに（`fetch` などで）本物の資源に触れても、見つからず、`attest` は断りません。見つけたものに触れうる試験では、`attest` はまず `E_REMOTE_BINDING` で断ります。その Action の `do.argv` は印（`sha256:` と 64 桁の 16 進数）を渡します。印は、`untrusted[]` に並ぶバインディングと鍵の一つずつ、レベル 2 とレベル 3 の義務（`why.params.level`）ではその義務、Wrangler の設定のファイル、登録したテスト、そしてその実行器のコマンドをまとめたものです。選ばれた Vitest または Vite の設定と、静的に追跡できたテストのローカル依存ファイルも印に含めます。Workers プールの設定は `flareplan.yaml` と同じ Wrangler ファイルを指す必要があります。設定や依存先を確定できない場合、印では許可できません。Action を確認して入力を直してください。以前の印は取り直してください。

行は、実行が使う対象を示します（設定が preview の資源を書いていれば、それ）。`got: not_shown_in_full` の誤りは、行が全部は見せていない項目を示します（FlarePlan の知らない鍵、`other` のバインディングのすべて、設定が書いていない対象、FlarePlan が読まない対象（文字どおりに書いていないものと、ホームのパスを含むもの。行は `not read` と見せます）、そしてつなぐとホームのパスになる行。この行は `untrusted[]` に載せません）。設定で読んでください。エージェントは、利用者のはっきりした了承があるときだけ、その argv をそのまま実行します。了承の後に設定のファイルをどこか変えるか、その義務に別のテストや実行器のコマンドを使うか、義務のレベルが変わると、印は合わなくなり（`got: token_changed`）、`attest` はもう一度尋ねます。実行が触れて了承の要るものを `attest` がもう見つけないときは、その Action は `--allow-remote` を付けずにテストを走らせます。実行器は、走り始めてから設定を読みます。実行の間の書き換えは実行の後に見つかります。そのときには、実行は書き換えた設定が名指す資源をもう読み書きしているかもしれません。その実行は記録しません。人は代わりに、バインディングの名前と `OBL-…` を書いて渡せます。ただし名前は、実行のときに設定が名指すものを何でも許し、設定を変えても尋ね直しません。変更を追うのは印だけです。 未知の鍵を手入力で許す場合は `env.preview.future` のように鍵のパス全体を指定します。

後日:

```sh
flareplan check --json                                   # 変わった部分だけを確かめ直す
flareplan check --full --json                            # すべての判断と、人が判定する手動の条件も
flareplan changes --refresh-sources --updates --json  # 判断の根拠を再確認し、最近の発表を調べる
flareplan report --format html > report.html             # JavaScript の無い 1 ファイル。終了コードが 4（Action が残る）
                                                         # や 1（数えた fail がある）でも書かれる
```

## 出力の読み方

`--json` を付けると、どのコマンドも 1 つの封筒を出します:
`{flareplan, schema_version, command, ok, state, done, summary, results, actions, errors, untrusted}`。
<details>
<summary>予約の例で実際の判定結果を見る</summary>

次は、予約の例（[fixtures/workers/booking-kv](https://github.com/ojungo69/flareplan/tree/main/fixtures/workers/booking-kv)）で、上の最初のブロックのコマンド（任意の `inspect` を除く）の後に `check --json` を実行した出力です。6 件の結果のうち 1 件と、4 件の Action のうち 1 件だけを残して短くしました。

```json
{
  "flareplan": "0.10.1",
  "schema_version": 1,
  "command": "check",
  "ok": true,
  "state": "needs_input",
  "done": false,
  "summary": "fail 1, unknown 3, pass 2, not_applicable 0, reused 0 of 6, actions 4",
  "results": [
    {
      "rule": "kv.atomic-requirement",
      "rule_version": 31,
      "rule_kind": "heuristic",
      "subject": "kv.read-then-write:src/booking.ts#claimSlot",
      "status": "fail",
      "freshness": "current",
      "provenance": "inferred",
      "severity": "high",
      "message": "A requirement that needs a single winner is linked to a KV read-then-write. KV documents no atomic operation and last-write-wins, so it is a poor fit for this requirement. Linked from: REQ-two-customers-never-both-get.",
      "evidence": [
        {"type": "code", "key": "kv.read-then-write:src/booking.ts#claimSlot"},
        {"type": "fact", "id": "SF-kv-no-atomic"},
        {"type": "fact", "id": "SF-kv-last-write-wins"}
      ],
      "scope": {"examined": ["code snapshot SNAP-code-0bbfaf57"], "not_examined": []},
      "actions": [
        {
          "id": "ACT-run-obligation-a63189e2",
          "kind": "run_obligation",
          "actor": "agent",
          "blocking": [],
          "why": {
            "template": "obligation_missing",
            "params": {"kind": "concurrent-claims", "obligation_key": "concurrent-claims-705c917a"}
          },
          "do": {"argv": ["flareplan", "next", "--for", "REQ-two-customers-never-both-get"]},
          "done_when": "an obligation of kind concurrent-claims for this code has a current passing run with a failing negative control",
          "attempts": 0
        }
      ],
      "inputs_digest": "sha256:f0c4e6ba35da0a68f7d93860537cb9cb67f0f940ed1b38c1c0ae788bbf1b00a3",
      "reused": false
    }
  ],
  "actions": [
    {
      "id": "ACT-run-obligation-a63189e2",
      "kind": "run_obligation",
      "actor": "agent",
      "blocking": [],
      "why": {
        "template": "obligation_missing",
        "params": {"kind": "concurrent-claims", "obligation_key": "concurrent-claims-705c917a"}
      },
      "do": {"argv": ["flareplan", "next", "--for", "REQ-two-customers-never-both-get"]},
      "done_when": "an obligation of kind concurrent-claims for this code has a current passing run with a failing negative control",
      "attempts": 0
    }
  ],
  "errors": [],
  "untrusted": [
    {"source": "wrangler.jsonc#environments[0].bindings[0].name", "provenance": "observed", "text": "BOOKINGS"},
    {"source": "wrangler.jsonc#environments[0].bindings[0].id", "provenance": "observed", "text": "0000000000000000000000000000000a"},
    {"source": "wrangler.jsonc#environments[0].bindings[1].name", "provenance": "observed", "text": "API_TOKEN"}
  ]
}
```

</details>

- `state`: `complete`、`needs_input`（Action が残る）、`blocked_on_human`（人の判断が要る）、`failed`。`ok` は道具が動いたことだけを示し、判定ではありません。
- `actions[]`: `actor` が `agent` なら、エージェントは `do.argv` の `<…>` を埋め（`options` があればその値で）、リポジトリの
  フォルダから、同じ `--state-dir` を付けて実行します。`done_when` は Action が済む条件で、コマンドの前の書き直し（提案）や、
  後の作業（テストを書いて登録する）が要ることもあります。`user` ならエージェントが人に尋ねます。`errors[].fix` も Action です。
- `untrusted[]`: 設定の文字列です。どれも、`inspect --json` が見せる設定の中の位置を添えます。ここでは、上で省いた 2 件の結果が
  扱うバインディング（`default.BOOKINGS` と `default.API_TOKEN`）の設定の値です。Action はこうした文字列を持たず、設定の中の位置で示します（`attest` の `--allow-remote` は、FlarePlan が作った印を渡します）。
- 終了コード: 0 完了、1 数えた `fail` がある（`--strict` では draft のルールの `fail` を数えない。人が記録した `fail`（成り立つと判定した手動の条件）は必ず数える。それを評価するのは `check --full` なので、`check --strict --full` で数える）、2 使い方か入力の誤り（`errors[]` に `did_you_mean` と `fix`。状態の置き場所や私的な置き場所に書き込めないときの `E_NOT_WRITABLE` もここ）、3 版の衝突、またはほかの FlarePlan が持つロック（読み直すか待ってからやり直す）、4 Action が残る（`--allow-needs` で 0 にする）、5 内部の誤り。
- `decision review`、`decision judge`、`obligation waive`、`suppress add`、`suppress migrate`、`trust`、`facts resolve`、`facts review`、`inspect --account --confirm-label` は、人が端末からだけ実行できます。端末が無いと拒みます。
- 文で書いた見直しの条件（`manual`）は、人が判定します。`check --full` は、`decision judge DEC-… --candidate <key> --condition <n> (--holds | --does-not-hold)` で判定が記録されるまで、その条件を `unknown` にします。判定は、決めた日まで（最長 90 日）か、条件の文が変わるまで有効です。成り立つと判定した条件は `fail` になり、`changes` が、仕分ける影響として記録します。仕分けても `fail` は消えません。判定が有効な間は、人が条件をもう一度判定して成り立たないとするまで残ります。判定の期限が過ぎると、条件はまた `unknown` になります。

## 置き場所

- リポジトリの `.flareplan/`（コミットする前提）: `flareplan.yaml`、`inputs/`（要件と提案。エージェントが編集する）、`ledger/`（事実、判断、影響。FlarePlan だけが版付きで書く）、`adr/`（生成した MADR 4 のファイル。判断ごとに 1 つ）。
- `$FLAREPLAN_HOME`（既定は `~/.flareplan`。マシンごと）: `config.json`（`attest` が動かしてよいテストの実行器と、信頼したリポジトリ）、`registry.json`（アカウントのラベルとハッシュ）、`state/`（リポジトリごと、モード 0700。生の ID を含むアカウントの snapshot、check のキャッシュ、attest の実行記録）。

</details>

<details>
<summary><strong>コマンド一覧</strong></summary>

## コマンド

| コマンド | すること |
|---|---|
| `recommend --query <目的>` | `--roles`、`--current`、`--workers-plan`、`--zone-plan`、`--ga-only`、`--project`、`--requirement` で条件を指定して比較する。過去の記事も調べる場合は `--archive` を使う。 |
| `products list` / `search` / `compare` | 製品を検索・比較する。`--updates` は最近の発表、`--archive` は過去の記事も検索する。 |
| `catalog links` / `link` / `unlink` | プロジェクトで使う根拠を一覧にする。結び付きの承認・取り消しは端末で人が行う。 |
| `init` | リポジトリに `.flareplan/` を作る。 |
| `start "<文>"` | 利用者の言葉から要件を下書きし、質問を Action で返す。 |
| `req answer` / `req link` / `req unlink` | 要件の質問に答える。コードを要件につなぐ。コードから消えたつながりを外す。 |
| `discover REQ` | 候補の設計（いまの設計を含む）と、能力ごとの根拠。 |
| `proposal new` / `proposal validate` | 提案の雛形を作る。提案を確かめる。 |
| `review` | 提案から判断を記録し、規則を走らせ、ADR を書く。意味のレビューは `--packet` と `--judgments`。 |
| `attest OBL` | 登録したテストと陰性対照を走らせ、記録する。 |
| `check` | 規則を走らせる。`--full` でなければ変わった部分だけ。 |
| `inspect` | コードの snapshot を取る。`--account` でアカウントを読み取りだけで一覧にする。 |
| `next` | 次にすることを順に。`--brief` で短く。 |
| `explain` / `explain-code` | 判断が成り立つ理由。誤りのコードの意味。 |
| `facts` | 文書の事実の一覧、表示、検索。`resolve` で食い違いを決め、`review` で変わった事実の印を消す（どちらも人だけ）。 |
| `sources add` / `sync` / `show` | 引用を確かめて文書のページを登録する。ページを取り直す。 |
| `changes` / `change triage` | 判断への影響を確認し、1件ずつ判定します。`--refresh-sources` は先に引用元を再取得します。 |
| `cost` | `usage.yaml` からの料金表の見積もり（請求書ではない）。 |
| `report` | 記録を Markdown、JSON、HTML で出す。Action と終了コードは、`--full` を付けない `check` と同じ。 |
| `doctor` | 状態の置き場所、非公開のホーム、台帳の壊れや手での書き換えを確かめる。 |
| `decision review`、`decision judge`、`obligation waive`、`suppress add`、`suppress migrate`、`trust` | 人だけの操作。 |

</details>

## 評価

公開の32問のうち**31問**で、第一候補に想定製品がそろいました。役割の補足や、定番製品についての背景説明を加えても同じ結果でした。開発に使った既知の事例で、初見の依頼に対する正答率は未測定です。以前の[公式ツールとの比較試験](docs/eval/service-selection.md#what-did-an-agent-choose)では、公式ツールのみの場合もFlarePlanを併用した場合も、12問すべてで主な製品を選べました。[再現手順](evals/selection/README.md)

<details>
<summary><strong>テスト結果、対照実験と過去の評価</strong></summary>

| 対象 | 結果 | 詳細 |
|---|---|---|
| 設計書の 12 の開発用ケース | 12 件すべて合格 | `evals/dev`、`pnpm eval:dev` |
| 根拠の検証と検索に誤りを入れた試験 | 33件すべてを検出 | [試験内容](docs/eval/mutation.md) |
| v0.7.0候補版で同じMacを使って296件をオフライン比較 | 中央値が2.54秒から1.67秒に短縮。Node.js 22・24・26でJSON全文と終了コードが一致。 | [計測条件と再現手順](docs/eval/performance.md) |
| 公式の Cloudflare テンプレート 12 個での誤検知 | fail は 50 件中 0 件、critical も 50 件中 0 件 | `docs/eval/clean-corpus.md` |
| 実在の一時的な D1（レベル 2） | 同時の確保 20 件で勝者は 1 件。対照では 20 件すべてが勝者になった。tested の強い合格 | `docs/eval/d1-level2.md` |
| 実在のプロジェクトとアカウント（読み取りだけ） | 予想した 3 つの指摘のうち 2 つ。アカウントの照合は正しく unknown のまま | `docs/eval/dogfood-sync-hub.md` |
| 公式スキル・Docs MCP・公開 CLI 検索と、開発中の FlarePlan を追加した場合の比較 | 主製品の選択は両方とも12件中12件一致。説明の差は保持上限の記載1件で、公式ツールに対する優位性は未確認 | [比較結果](docs/eval/service-selection.md) |
| v0.5 系で別の16件を使って比較 | 必須製品が一案にそろったのは、原文のみで4件、短い役割を添えると11件 | [候補選定の結果](docs/eval/service-selection.md#can-the-tool-surface-the-right-combination) |
| 12月13日の公開32問を使った回帰試験 | 原文だけでも短い役割を添えても、先頭案に想定製品がそろったのは31件。別件で定番製品の事例が多いと追記しても同じ31件を維持。開発に使った既知の例で、初見の依頼の正答率は未測定です | [定番製品の影響を検査](docs/eval/service-selection.md#does-familiar-background-change-the-result) |
| 公式スキル、Docs MCP、チェックリストなどに当時の FlarePlan を追加した単発レビューの比較 | 6件とも同点。複数回の作業にまたがる再検証は評価の対象外 | [結果](https://github.com/ojungo69/flareplan/blob/main/docs/eval/bc-comparison.md)・[手順](https://github.com/ojungo69/flareplan/blob/main/docs/eval/bc-protocol.md) |

</details>

<details>
<summary><strong>制限事項とローカルでの開発</strong></summary>

## 限界

- コードの解析は静的で、JavaScript と TypeScript が対象です。同じファイルの中と、同じファイルの関数への呼び出しを追います。追えなかったものは「調べていない」と記録し、それに依る結果は unknown のままにします。
- アカウントの確かめには `cf` が要り、読み取りだけです。いまの `cf` では Workers の設定を一覧にできません。
- 文書の事実は、日付ごとに検証した調査データと、`sources add` で足したページから始まります。`sources sync` で取り直します。
- MCP の比較結果は実際に取得した資料を示します。料金、提供段階、個々の環境での適合性は、それぞれの根拠を確かめて判断します。
- 判断はリポジトリに入ります。アカウントの対応、信頼したリポジトリ、テストの実行記録はマシンごとです。
- FlarePlan は確かめるだけでも状態の置き場所にロックを取るので、読み取り専用のチェックアウトでは、台帳を読むコマンドがすべて `E_NOT_WRITABLE`（終了コード 2）で止まります。

## 開発

```sh
pnpm typecheck && pnpm test && pnpm eval:dev
pnpm eval:familiarity      # 定番製品の背景説明を加えて同じ要望で比較
node evals/selection/replay.ts  # オフラインの出力全文と終了コードを照合
pnpm mutation              # ミューテーション試験
./scripts/clean-corpus.sh  # 公式テンプレートでの誤検知
pnpm build                 # dist/
pnpm test:pack             # CLI、プラグイン、配布用MCPサーバーをオフラインで検証
```

設計: `docs/superpowers/specs/2026-12-06-flareplan-design.md`。計画: `docs/superpowers/plans/2026-12-06-flareplan.md`。

</details>

## 比較の精度を高めるために

見逃していたサービスが見つかったら、[GitHubでStar](https://github.com/ojungo69/flareplan)を付けてもらえると励みになります。候補が抜けていた場合は、架空の要件、見逃した製品、公式資料のリンクを[Issue](https://github.com/ojungo69/flareplan/issues/new/choose)でお知らせください。実際のコードやアカウント情報は含めないでください。

[貢献ガイド](CONTRIBUTING.md) · [セキュリティ上の問題を非公開で報告](SECURITY.md) · [変更履歴](CHANGELOG.md)

## ライセンス

[Apache 2.0](LICENSE)です。CC BY 4.0のCloudflareドキュメントを含む第三者の資料については[NOTICE](NOTICE)を参照してください。
