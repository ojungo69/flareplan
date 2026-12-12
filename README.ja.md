# FlarePlan

[English](README.md) · [日本語](README.ja.md)

[![CI](https://github.com/ojungo69/flareplan/actions/workflows/ci.yml/badge.svg)](https://github.com/ojungo69/flareplan/actions/workflows/ci.yml) [![公式情報の取得状況](https://github.com/ojungo69/flareplan/actions/workflows/product-index.yml/badge.svg)](https://github.com/ojungo69/flareplan/actions/workflows/product-index.yml) [Apache-2.0](LICENSE)

FlarePlan は、プロジェクトの要件から Cloudflare のサービスを選ぶための OSS です。エージェントが候補を探し、公式資料を引用して比較し、採用理由をコードと一緒に残せます。Cloudflare 公式の MCP やスキルで調べたことを、自分のプロジェクトの判断に結び付けます。

> ユーザーのコードを隔離環境で実行したい。Cloudflare Sandboxes と Containers を比べて。最近の発表も確認して、まだ裏付けが取れていない制限を教えて。

**Codex、Claude Code、Grok Build、Antigravity（agy）のプラグイン**として使えます。単体の CLI とローカルの MCP サーバーもあります。公開情報を調べるだけなら Cloudflare のアカウントは不要です。

## インストール

GitHub の公開タグから4つのプラグインを使えます。必要なのは Node.js 22.18 以降と pnpm 12.28.0 です。npm へのログインや FlarePlan のグローバルインストールは不要です。エージェントを起動するターミナルで次を実行します。

```sh
git clone --depth 1 --branch v0.4.0 https://github.com/ojungo69/flareplan.git
cd flareplan
pnpm install --frozen-lockfile
export PATH="$PWD/plugin/scripts:$PATH"
flareplan --version
```

続いて、同じフォルダーで使いたいエージェントの行を実行し、新しいセッションを開きます。チェックアウトはその場所に残してください。次回以降も使う場合は、この `plugin/scripts` の絶対パスをシェルの `PATH` に追加します。

| エージェント | 専用プラグインの登録 |
| --- | --- |
| Codex CLI | `codex plugin marketplace add "$PWD"` の後に `codex plugin add flareplan@flareplan` |
| Claude Code | `claude plugin marketplace add "$PWD"` の後に `claude plugin install flareplan@flareplan` |
| Grok Build | `grok plugin install "$PWD/plugin" --trust` |
| Antigravity CLI | `agy plugin install "$PWD/plugin"` |

Grok の `--trust` は指定したプラグインを信頼する操作です。4つのプラグインに、共通の調査スキルと公開情報を検索・比較する MCP ツールが入っています。npm からの導入、Claude の任意フック、オフライン利用、特定のプロジェクトに判断を記録する設定は[接続ガイド](docs/mcp-clients.md)にあります。npm に公開済みの版は[バージョン一覧](https://www.npmjs.com/package/flareplan?activeTab=versions)で確認できます。

## 要件からサービスを探す

```sh
flareplan products search --query "隔離環境でコードを実行" --json
flareplan products compare sandbox containers --query "isolated execution" --json
flareplan products search --query "packfiles" --updates --json
flareplan products search --query "control plane" --archive --json
flareplan products search --query "Workers" --archive --archive-page 2 --publication-offset 5 --json
```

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

2026年12月12日の点検では、文書149項目と販売68項目を合わせた**217の掲載ID**のうち、213件から直接引用でき、4件は関連資料のみでした。能力と根拠をあらかじめ整理したカタログは13製品・19能力です。他の製品にも、プロジェクトで確認した引用と `project-*` の能力を結び付けられます。[全件点検の記録](https://github.com/ojungo69/flareplan/blob/main/docs/eval/product-coverage.md)・[公式情報の取得状況](https://github.com/ojungo69/flareplan/actions/workflows/product-index.yml)

## 公式ツールとどう使い分けるか

一度の相談で候補を絞り、最新の仕様を調べて実装するなら、[Cloudflare 公式スキル](https://github.com/cloudflare/skills/tree/main/skills/cloudflare)と[公式 MCP](https://developers.cloudflare.com/agents/model-context-protocol/cloudflare/servers-for-cloudflare/)から始められます。FlarePlan は、その判断をプロジェクトのコードや要件と照らし合わせ、後から検証するときに役立ちます。

たとえば、二重予約を防ぐために D1 への条件付き書き込みを採用し、KV 単独の案を見送ったとします。見送った根拠の引用が消えたら、`sources sync` と `changes` で当時の理由をたどれます。[予約の検証例](https://github.com/ojungo69/flareplan/blob/main/evals/dev/10-rejection-reason-changed/case.yaml)

標準のプラグインは公開情報の検索と比較に使えます。要件の記録と再検証には CLI か、[対象プロジェクトを `--repo` で指定した MCP](docs/mcp-clients.md#search-and-compare-products) を使います。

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

次の穴は未解決です。どれも issue で追っていて、まだ直していません。`complete` の実行を、書かれている以上のものと読まないでください。

- 相対 import の先はファイルごとに解析します。別ファイルの型のないヘルパーに Worker の env を丸ごと渡すと、どのバインディングを読むかを見落とすことがあります（#20）。
- `attest` が読むのは `flareplan.yaml` が指す Wrangler 設定だけで、Vitest の workers プールが自分の設定で指す別の設定は読みません。また、その印は、登録したテストが import するファイルを含みません（#25）。
- 条件付きの UPDATE は、そのテーブルの UPDATE トリガーが確かめる列を戻すかもしれなくても、軽減済みのままです（#27）。
- 出力の伏せ字は、タブや改行で分かれた秘密の一部を見逃します（#28）。
- ホームディレクトリのパスを細工した書き方は、たとえばコードのキーの中などから、出力に届くことがあります（#16）。

## はじめ方

既存のプロジェクトをレビューする（リポジトリの最上位で）:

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

`attest` は、テストが触れうるものを Wrangler の設定から見つけます: remote のバインディング、remote かもしれないもの、FlarePlan の知らない鍵、そしてレベル 2 とレベル 3 の義務（そのテストは `cf`、`wrangler`、`fetch` から本物の資源に届きうる）。こうした試験は、`--allow-remote` を付けたときだけ走ります。レベル 1 の試験が、バインディングを通さずに（`fetch` などで）本物の資源に触れても、見つからず、`attest` は断りません。見つけたものに触れうる試験では、`attest` はまず `E_REMOTE_BINDING` で断ります。その Action の `do.argv` は印（`sha256:` と 64 桁の 16 進数）を渡します。印は、`untrusted[]` に並ぶバインディングと鍵の一つずつ、レベル 2 とレベル 3 の義務（`why.params.level`）ではその義務、Wrangler の設定のファイル、登録したテスト、そしてその実行器のコマンドをまとめたものです。印と、`attest` が見つけるものが扱うのは、`flareplan.yaml` が名指す Wrangler の設定と、登録したテストのファイルだけです。テストの実行器はその同じ設定を使う必要があり、テストが読み込むほかのファイルは扱いません（issue #25 で両方を追います）。行は、実行が使う対象を示します（設定が preview の資源を書いていれば、それ）。`got: not_shown_in_full` の誤りは、行が全部は見せていない項目を示します（FlarePlan の知らない鍵、`other` のバインディングのすべて、設定が書いていない対象、FlarePlan が読まない対象（文字どおりに書いていないものと、ホームのパスを含むもの。行は `not read` と見せます）、そしてつなぐとホームのパスになる行。この行は `untrusted[]` に載せません）。設定で読んでください。エージェントは、利用者のはっきりした了承があるときだけ、その argv をそのまま実行します。了承の後に設定のファイルをどこか変えるか、その義務に別のテストや実行器のコマンドを使うか、義務のレベルが変わると、印は合わなくなり（`got: token_changed`）、`attest` はもう一度尋ねます。実行が触れて了承の要るものを `attest` がもう見つけないときは、その Action は `--allow-remote` を付けずにテストを走らせます。実行器は、走り始めてから設定を読みます。実行の間の書き換えは実行の後に見つかります。そのときには、実行は書き換えた設定が名指す資源をもう読み書きしているかもしれません。その実行は記録しません。人は代わりに、バインディングの名前と `OBL-…` を書いて渡せます。ただし名前は、実行のときに設定が名指すものを何でも許し、設定を変えても尋ね直しません。変更を追うのは印だけです。

後日:

```sh
flareplan check --json                                   # 変わった部分だけを確かめ直す
flareplan check --full --json                            # すべての判断と、人が判定する手動の条件も
flareplan sources sync --json && flareplan changes --updates --json  # 判断の根拠を再確認し、最近の発表を調べる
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
  "flareplan": "0.4.0",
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

## コマンド

| コマンド | すること |
|---|---|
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
| `changes` / `change triage` | 記録した判断への変更の影響。1 件へのエージェントの判定。 |
| `cost` | `usage.yaml` からの料金表の見積もり（請求書ではない）。 |
| `report` | 記録を Markdown、JSON、HTML で出す。Action と終了コードは、`--full` を付けない `check` と同じ。 |
| `doctor` | 状態の置き場所、非公開のホーム、台帳の壊れや手での書き換えを確かめる。 |
| `decision review`、`decision judge`、`obligation waive`、`suppress add`、`suppress migrate`、`trust` | 人だけの操作。 |

## 評価

| 対象 | 結果 | 詳細 |
|---|---|---|
| 設計書の 12 の開発用ケース | 12 件すべて合格 | `evals/dev`、`pnpm eval:dev` |
| 正直さの規則のミューテーション | 21 件すべてを検出 | `docs/eval/mutation.md` |
| 公式の Cloudflare テンプレート 12 個での誤検知 | fail は 50 件中 0 件、critical も 50 件中 0 件 | `docs/eval/clean-corpus.md` |
| 実在の一時的な D1（レベル 2） | 同時の確保 20 件で勝者は 1 件。対照では 20 件すべてが勝者になった。tested の強い合格 | `docs/eval/d1-level2.md` |
| 実在のプロジェクトとアカウント（読み取りだけ） | 予想した 3 つの指摘のうち 2 つ。アカウントの照合は正しく unknown のまま | `docs/eval/dogfood-sync-hub.md` |
| 公式スキル、Docs MCP、チェックリストなどに当時の FlarePlan を追加した単発レビューの比較 | 6件とも同点。複数回の作業にまたがる再検証は評価の対象外 | [結果](https://github.com/ojungo69/flareplan/blob/main/docs/eval/bc-comparison.md)・[手順](https://github.com/ojungo69/flareplan/blob/main/docs/eval/bc-protocol.md) |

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
pnpm mutation              # ミューテーション試験
./scripts/clean-corpus.sh  # 公式テンプレートでの誤検知
pnpm build                 # dist/
pnpm test:pack             # npm のパッケージを作り、入れて動かす
```

設計: `docs/superpowers/specs/2026-12-06-flareplan-design.md`。計画: `docs/superpowers/plans/2026-12-06-flareplan.md`。

## 貢献とセキュリティ

貢献を歓迎します。`CONTRIBUTING.md`（英語）に、通すべき試験と、変更が守る決まりがあります。脆弱性は、公開の Issue ではなく、`SECURITY.md` のとおり非公開で報告してください。変更の記録は `CHANGELOG.md` にあります。

## ライセンス

FlarePlan のライセンスは Apache License, Version 2.0 です（`LICENSE`）。第三者の素材を、それぞれのライセンスで含みます。Cloudflare の文書の抜粋（CC BY 4.0）もその一つです。一覧は `NOTICE` にあります。
