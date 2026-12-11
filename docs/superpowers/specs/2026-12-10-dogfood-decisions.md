# FlarePlan: 公開した 0.1.0 を使って見つかったことで決めたこと（2026-12-10）

決めたのは Claude Code（主担当、`AGENTS.md` の「Design decisions」）。オーナーは 2026-12-10 に「全部任せる。強化できる点、
改善点、設計の見直しを、全力で最高のものにして」と頼んだ。そこで、npm に公開した 0.1.0 を、まっさらな環境で新しい利用者
（README と SKILL.md だけを読むエージェント）として最後まで使い（要件 → 判断 → コードの変更 → `attest`）、つまずいた所を
記録した。そのうち、コマンドの約束（設定の項目、ルールの意味、コマンド）を変えるものを、ここに記録する。

この記録は、実装の前に書いた。どの判断も、誠実さの決まりを弱めない。行番号は、`main` の `4f357a7` のもの。
実装のレビューの後で改めた所には、「レビューの後で」と書いた。

試しの記録（つまずき S1〜S7）のうち、約束を変えないもの（S1: 雛形が否定の対照の変数を記録に書かせてしまう、S3: SKILL.md の
提案の道筋、S5: 雛形が Vitest 用であること）は、別の PR で直す。

---

## 判断 12: 秘密に見える `vars` に、人が「秘密ではない」と答えて記録できるようにする

### いまの動き

- `config.plaintext-secret` は、秘密らしい名前で 8 文字以上の文字列の `var` を `unknown` にし、`ask_user` の Action を付ける
  （`src/rules/config-plaintext-secret.ts:48-57`）。`actor` は `user`、`options` は `secret` と `not-a-secret`、`do.argv` は
  `flareplan check`、`done_when` は「`<名前>` is moved to a secret, or confirmed not to be one」。
- 「秘密ではない」という答えを記録する場所が、どこにも無い。誤検知のとき、`done_when` は決して真にならず、`unknown` が
  いつまでも残る。決まり「どの `unknown` にも、それを本当に解く Action がある（`done_when` が真になりうるかを確かめる）」に
  反する。試しの利用者は、答えようがなく、Action を残したまま終えた（S2）。

### 案

| 案 | 中身 | 利点 | 欠点 |
|---|---|---|---|
| A | `.flareplan/flareplan.yaml` に `plain_vars`（人が秘密ではないと確かめた `var`、`<環境>.<名前>` の並び）を足す。ルールはそれを読み、並んだ `var` には `not_applicable` を返す | どの設定ファイルを読むか（`config:`、`2026-12-10-decisions.md` の判断 5 の `config_not_chosen`）と同じ型。答えが人の書くファイルに残り、レビューで見える | 設定の項目が 1 つ増える。`flareplan.yaml` が変わるので、フックの信頼（`trust`）は登録し直しになる |
| B | 人だけが使う新しいコマンド（端末が要る）で、答えを ledger に記録する | 人だけが記録できる | コマンドと記録の種類が増える。設定ファイルに置くほかの答えと揃わない |
| C | いまのまま | 約束が変わらない | `unknown` を解けない。決まりに反する |

### 決定: A

決まりを満たす最小の変更で、同じ種類の答え（どのファイルを読むか）と同じ場所、同じ形になる。エージェントが人に聞かずに
書くおそれは `config:` と同じで、SKILL.md に「人に聞いてから書く」と書く（Action の `actor` は `user` のまま）。

### 仕様

- `ProjectSettings` に `plain_vars` を足す（任意）。各項目は `<環境>.<名前>`（環境は `default` か名前付きの環境。
  `src/rules/config-plaintext-secret.ts` の `subject` と同じ形）。形の違う項目は、設定の誤りとして `E_VALIDATION`。
  レビューの後で、確かめる形を「点の前と後に 1 文字以上」だけにした（改行も 1 文字に数える）。設定は、環境と `var` の
  名前に、点や `-`、改行を含むどんな文字も許す。`subject` が出しうる形を設定ファイルが受けないと、人の答えを記録
  できず、`unknown` が解けない。
  名前に点がありうるので、点で二つに分けては確かめられない。ルールは `subject` と文字列が同じかだけを見る。ただし、
  環境と名前をつないだ文字列が、別の `var` と同じになることがある（環境 `a` の `b.X_TOKEN` と、環境 `a.b` の
  `X_TOKEN`）。初めはルールの制限に書くだけにしたが、PR 全体のレビューの後で改めた: 一つの項目が両方に当たり、
  人に尋ねなかった方の `var`（別のアカウントかもしれず、本当に秘密かもしれない）まで `not_applicable` にしてしまう。
  そこで、同じ文字列を出す `var` が二つ以上あるときは `plain_vars` を読まず、Action にも `plain_vars` の道を出さない
  （下の、名前が同じ環境と同じ扱い）。Action の ID は、ふつうは `subject` から作る（環境が増えたり減ったりしても
  変わらない）。同じ文字列を出す `var` が二つ以上あるときと、名前が同じ環境では、環境の番号と `var` の名前から作り、
  二つの `var` の問いを一つに混ぜない。二つの形は、ルールの ID の直後の文字（`:` と `#`）で分け、どんな環境の名前
  （たとえば `1:default`）でも、ふつうの形がもう一方の形と同じ文字列にならないようにする。
- `config.plaintext-secret` は `settings` も読む（`reads` に足す）。`plain_vars` に並んだ `var` は `not_applicable`
  （深刻度 `info`、出所 `observed`、message は「`flareplan.yaml` の `plain_vars` に並び、秘密ではないと記録されている」。
  FlarePlan が確かめたのは記録があることだけなので、人が確かめたとは書かない）。並んでいない `var` は、
  これまでどおり `unknown`。結果が変わるので、ルールの `version` を 2 から 3 にする（レビューの後の直しで 4、
  同じ文字列を出す `var` の直しで 5、Action の ID の形の直しで 6、写せない `subject` の直しで 7、判断 16 で 8 と 9）。結果の `subject` は 300 文字で切られる
  （`src/rules/types.ts` の `SUBJECT_MAX`）ので、それより長い `subject` は写せない。出力が伏せる文字列（秘密に見える
  文字列、32 桁の 16 進数の並び、ホームのパス）を含む `subject` も同じ（`src/core/output.ts` の `jsonShowsAsIs`。JSON は
  改行をそのまま保つので、改行は妨げない）。そのときは Action に `plain_vars` の道を出さない（`options` は `secret`
  だけ）。`subject` の全体を書いた項目は、これまでどおり読む。
- レビューの後で足した: 最上位と、`default` という名前の名前付きの環境は、どちらも環境の名前が `default` なので、
  同じ名前の `var` の `subject` が同じになり、一つの項目が、別のアカウントかもしれない二つの環境の `var` に当たる。
  そこで、ほかの環境と名前が同じ環境では `plain_vars` を読まず、Action の `done_when` にも `plain_vars` の道を
  書かない（決して真にならない道を示さないため）。その `var` は、secret に移すことでだけ解ける。環境の名前が空で、
  スキーマが受け付けない項目になるときも同じにする。そのときは、Action の `options` からも `not-a-secret` を外す。
  `env.resource-mapping` の `resourceIdentities` が、名前が同じ環境に `flareplan.yaml` のアカウントのラベルを
  当てないのと同じ扱いで、ルールの制限に書く。
- Action の `done_when` を「the var in this result's subject is moved to a secret, or .flareplan/flareplan.yaml lists
  this result's subject under plain_vars」にする（`<環境>.<名前>` は結果の `subject`。`done_when` には設定の名前を
  書かない）。`actor`、`options`、`do.argv` は変えない。
- 確かめは名前だけで行う。FlarePlan は値を読まないので、後で同じ名前に本物の秘密が入っても見分けられない。これをルールの
  制限（`limitations`）に書く。
- SKILL.md の `var_may_be_secret` の説明に、人の答えごとの手順（秘密なら secret に移して `vars` から消す。秘密でないなら、
  人がそう言ったときだけ `plain_vars` に書く）を書く。

---

## 判断 13: 判断を実装した後、選ばなかった候補が引いたコードが消えても、根拠の誤りにしない

### いまの動き

- `evidence.integrity` は、判断のすべての候補（選ばなかった現状維持も含む）の主張と判定が引いたコード鍵を、いまのコードの
  走査と照らし、見つからなければ `fail` にする（`src/rules/evidence-integrity.ts:18`、`121-127`）。
- 現状維持を退けて新しい設計を選び、その設計どおりにコードを直すと、現状維持が引いていたコード（例:
  `kv.read-then-write:src/booking.ts#claimSlot`）が消え、判断そのものが `fail` になる。判断を実装すると必ず起きる。
- `review --rebase` でも直らない。`depsOf`（`src/protocol/review.ts`）は、いま見つかるコード鍵の digest しか記録しない。
- 試しの利用者は、現状維持の主張から根拠を消して切り抜けた（S4）。これは「なぜ現状維持を退けたか」の記録を消すことになる。

### 案

| 案 | 中身 | 利点 | 欠点 |
|---|---|---|---|
| A | 選ばなかった候補だけが引いたコード鍵は、判断を記録したときに見つかっていれば（判断の `deps.code` にあれば）、いま見つからなくても `fail` に数えない。message に、走査で見つからない鍵として件数と鍵を書く（レビューの後で、「判断の後に変わった」から改めた）。一度も見つからなかった鍵は、これまでどおり `fail`。`review --rebase` と判断の更新では、選ばなかった候補が引いて、いまは見つからない鍵の digest を、前の記録から引き継ぐ | 判断を実装しても `fail` にならない。作り話や打ち間違いの鍵は、これまでどおり見つかる。根拠を消さずに済む | 選ばなかった候補のコードが消えたことは、`fail` ではなく message でだけ知らせる |
| B | 現状維持（`kind: status-quo`）の候補だけを調べない | 単純 | 判断のときから無い鍵（作り話）も通る。ほかの選ばなかった候補で同じことが起きる |
| C | いまのまま（実装したら、根拠を消すか判断を作り直す） | 約束が変わらない | 判断を実装するたびに `fail` になり、記録を書き換えるよう促す |

### 決定: A

区別に要る材料（判断を記録したときに鍵が見つかったか）は、判断の `deps.code` にすでにある。消えた鍵を、走査で
見つからないと事実どおりに書き（レビューの後で、「判断の後に変わった」から改めた）、作り話の鍵は見逃さない。選ばなかった
候補を退けた理由は、その候補が見直しの条件（`reconsider_when`）で見張るものであり、根拠のコードが消えたことでは変わらない。

この `pass` が誠実さの決まりを緩めない理由（レビューの後で足した）: `pass` は、確かめたことだけに基づく。判断が頼る根拠
（選んだ候補の主張と、選んだ候補についての判定が引いた参照）は、これまでどおり、すべて解決しなければ `pass` にならない。
選ばなかった候補だけが引いた鍵については、判断を記録したときに見つかったこと（`deps.code` の digest）と、いまの走査が
その鍵を見つけず、そのファイルを飛ばしたとも記録していないことの二つを確かめ、鍵ごと message に書く。コードが消えたとは
書かない。一度も見つからなかった鍵は `fail`、走査が飛ばしたと記録したファイルの鍵は `unknown` のままなので、確かめて
いないことを `pass` とは言わない。

レビューの後で改めた: 初めは、二つ目を「いまの走査がそのファイルでその鍵を見つけない」と書いたが、確かめているのは、
走査の結果にその鍵が無く、そのファイルを飛ばした記録（`not_examined`）も無いことだけで、ファイルを読んだことは確かめて
いない。走査が入口からたどらなくなったファイルは、走査の結果に現れず、飛ばした記録も残らないので、その鍵も数えない鍵に
なる。走査がたどらない import（tsconfig の `paths` や Wrangler の `alias` で解く裸の指定子）を通して、まだ束ねられる
コードの鍵も、これに含まれる。走査の結果からは、消したファイルとたどらなくなったファイルを見分けられない。ファイルを
読んだことを求めると、消したファイルの鍵も「数えない鍵」でなくなり、判断を実装すると `fail` に戻る。`depsOf` が
digest を引き継ぐので、`staleCodeDeps` がその鍵のファイルを毎回「無い」と数え、解けない `obligation_stale_decision`
の Action も戻る。そこで動きは変えず、約束の文（この記録、ルールの制限、`goneNotSelectedCode` の説明）を、確かめていることに
合わせた。

### 仕様

- 選んだ候補（`selected`）の主張と、選んだ候補についての判定が引いた鍵は、これまでどおり（見つからなければ `fail`）。
  現状維持を選んだ判断では、現状維持の根拠は選んだ候補の根拠なので、消えれば `fail`。
- 選ばなかった候補の主張だけが引いた鍵で、いま見つからないもの:
  - 判断の `deps.code` にあれば、`fail` に数えない。message に「`<n>` code keys that only candidates not selected cite,
    and that resolved when the decision was recorded, are not found by the code scan」と鍵（5 つまで）を書く（レビュー
    の後で改めた）。ほかの参照がすべて解決すれば `pass`。
  - `deps.code` に無ければ、これまでどおり見つからない鍵として `fail`。
  - 走査が飛ばしたと記録したファイルの鍵は、これまでどおり `unknown`。走査が入口からたどらなくなったファイルは、
    飛ばしたと記録されないので、その鍵は一つ目の扱いになる（レビューの後で足した。上の「理由」を見よ）。
  - 判断が引くすべての参照が一つ目の扱いの鍵なら、解決する参照は一つも無い（レビューの後で足した）。`pass` にすると、
    何も解決しないまま通すことになるので、根拠を引かない判断と同じく `unknown`（深刻度 `medium`）にし、`ask_user` の
    Action（`decision_no_live_evidence`、`done_when` は「判断が、解決する事実、コード鍵、観測を一つ以上引く」）を付ける。
- 判定だけが引いた鍵は、この扱いに含めない（レビューの後で改めた。初めは「その候補についての判定」も含めていた）。
  `review --judgments` は判定の鍵の digest を記録しないので、判断を記録したときに見つかったことを記録で示せず、消えれば
  `fail` になる。示すには記録の項目を足す必要があるので、今回は制限に書く。
- `review --rebase` と判断の更新では、選ばなかった候補だけが引いて、いまは見つからず、前の記録の `deps.code` にある鍵の
  digest を引き継ぐ。引き継いだ digest は、判断の後にコードが変わったことを示す、静かな（知らせない）`code_changed` の
  影響の記録を一つ残す。これは事実どおりの記録で、知らせは増えない。
- 引き継いだ digest は判断の記録で、いまのコードへの依存ではない（レビューの後で足した）。`evidence.integrity` が数え
  ない鍵（`src/rules/heuristic-support.ts` の `goneNotSelectedCode`。同じ判定を共有する）は、義務の証明が古いかを
  調べるとき（`staleCodeDeps`）も、証明のコードがあるファイルの digest を判断の記録から探すとき（`recordedFileDigest`）も
  数えない。数えていたときは、更新しても digest が引き継がれるので、`obligation_stale_decision` の Action を実行しても
  決して解けず、決まり「どの `unknown` にも、それを本当に解く Action がある」に反した。走査できなかったファイルの鍵は、
  これまでどおり数える。証明を読む 5 つのルール（`d1.check-then-act`、`kv.atomic-requirement`、`kv.flag-propagation`、
  `queues.batch-redelivery`、`queues.idempotency`）は結果が変わるので、`version` を上げる。
- ルールの `version` を 10 から 11 にし、制限（`limitations`）と `docs/rules.md` に書く。F7 の直しとレビューの後の直しを
  合わせて、出すときの `version` は 15（PR 全体のレビューの後で、失敗の message の初めの文に、取りのけた鍵の数を書く直しを足した）。

---

## 判断 14: 要件から古いコードのつながりを外すコマンド `req unlink` を足す

### いまの動き

- 要件の `links.code` の鍵が、いまのコードに無くなると、`requirement_link_stale` の Action が出る
  （`src/protocol/requirements.ts:160-168`）。`do.argv` は `flareplan inspect`、`done_when` は「inspect で置き換えを探し、
  当てはまればつなぎ、古い項目を `links.code` から消す」。
- 消すコマンドが無く、要件の YAML を手で直すしかない（`req` の下位コマンドは `answer` と `link` だけ、`src/commands/req.ts:8`）。
  試しの利用者は、判断を実装した後、古いつながりを残したまま終えた（S4）。

### 案

| 案 | 中身 | 利点 | 欠点 |
|---|---|---|---|
| A | `flareplan req unlink REQ-… --code '<鍵>' --json` を足す。古い鍵を外す Action（`req unlink`）を出す | Action をそのまま実行できる。`req link` と対になる | コマンドが 1 つ増える |
| B | いまのまま（YAML を手で直す） | 約束が変わらない | Action の `do.argv` が、`done_when` に近づく操作を示さない |
| C | 置き換えるコマンド（`req relink --from --to`） | 1 回で済む | 置き換えが無い場合（要件がそのコードに関わらなくなった）を表せない |

### 決定: A

### 仕様

- `req unlink REQ-<key> --code '<鍵>'` は、要件の入力ファイルの `links.code` から、その鍵を 1 つ外す（`req link` と同じ書き方で
  ファイルを書く）。つながっていない鍵は `E_NOT_FOUND`（つながっている鍵を `did_you_mean` に）。
- 古い鍵を外す Action を、新しいテンプレート `requirement_link_gone` で足す。`do.argv` は
  `flareplan req unlink REQ-… --code <code key>`、`options` はいまのコードに無い鍵、`actor` は `agent`、`done_when` は
  「`links.code` に、走査で見つかる鍵だけが並ぶ」。走査が部分的なときや失敗したときは出さない（無いと言えないので）。
  鍵はリポジトリから来た文字列なので、判断 10 のとおり `do.argv` には書かず、`req link` と同じく `<code key>` の穴と
  `options` で渡す（ファイル名に `;` や `'` があるリポジトリで、シェルに渡したときに命令が混ざらないように）。
- 置き換えの鍵を選ぶ `requirement_link_stale` の Action（`inspect`、`options` は置き換えの候補）は、そのまま残す。
  `done_when` の終わりに「古い鍵は `req unlink` で外す」を足す。実装の初めの案では、この Action を `req unlink` に
  変えたが、置き換えの候補を失うので、2 つの Action に分けた。
- `flareplan help` の表、`req --help`、README のコマンドの表、SKILL.md に足す。
- レビューの後で足した:
  - SKILL.md は、外す鍵を `requirement_link_gone` の `options` から取ると書く（`requirement_link_stale` の `options` は
    置き換えの候補）。エージェントが鍵をシェルに `'<code key>'` で渡すとき、FlarePlan が走査した鍵には引用符も
    バッククォートも無い（`src/core/schema/common.ts` の `ScannedCodeKey`）が、要件のファイルに人が書いた鍵にはありうる。
    そこで、単一引用符は `'\''` と書くと SKILL.md に書く。README の `req link` の例も、鍵を単一引用符で囲む。
  - `requirement_link_gone` の `options` は、`link_code` と同じく 25 個までにし、残りの数を `params.more` に書く。
    残りは、見せた鍵を外した後に出る。
  - `next` の試行の数え方（spec §13.3）: `req unlink` も `req link` と同じく、`links.code` が変わったときだけ試行に
    数える。要件のほかの編集（優先度の答えなど）で数えると、外していないのに試行が増え、行き詰まりの知らせが早まる。
  - PR 全体のレビュー（GitHub の CodeRabbit）の後で足した: `requirement_link_gone` の Action の ID は、要件の ID だけで
    なく、まだ見つからない鍵の組からも作る。ID が同じままだと、鍵を一つ外すたびに `links.code` が変わるので、進んでいる
    解除が止まった試行に数えられ、4 件を順に外すと、最後の Action が行き詰まりと出ていた。鍵が一つ減れば新しい問いに
    なり、数え直す。見つからない鍵がすべて残る解除（走査が見つける鍵を外したなど）は、同じ Action のままで数える。

---

## 判断 15: Queues の死に札の問いにも、人の答えを記録する場所を置く

誠実さの監査（`docs/superpowers/specs/2026-12-10-audit-decisions.md` の前書き）の F11 で、判断 12 と同じ穴が
`queues.consumer-dlq` にも見つかった。

### いまの動き

- `queues.consumer-dlq` の 3 つの問い（`consumer_without_dlq`、`dlq_without_consumer`、`dlq_producers_unresolved`）は、
  設定を変えない答え（`accept-loss`、`consumed-elsewhere`、`confirm-dlq-only`）を `options` に出し、`done_when` は
  「…、または失ってよいと受け入れた」と書く（`src/rules/queues-consumer-dlq.ts:84-85`、`106-107`、`126-127`）。
  その答えを記録する場所が無く、`unknown` が解けない。

### 案

| 案 | 中身 | 利点 | 欠点 |
|---|---|---|---|
| A | `flareplan.yaml` に `queue_answers`（キューの名前 → 答え）を足す。問いが出す答えが記録されていれば `not_applicable` | 判断 12 の `plain_vars`、判断 5 の `config:` と同じ型。キューの名前で引くので、設定の並びが変わっても答えがずれない | 設定の項目が 1 つ増える |
| B | 答えを受け取る動詞を足す（監査の試験が求めた形: `do.argv` の `<…>` に答えを入れる） | 答えがコマンドで渡る | 動詞が増え、`config:` や `plain_vars` と型が揃わない。キューの名前は Action に入れられない（判断 10）ので、動詞は Action の ID から相手を探すことになり、仕組みが重い |
| C | いまのまま | 変わらない | `unknown` が解けない。決まりに反する |
| A2（レビューの後で足した） | A の鍵を `<環境>.<キューの名前>` にする（環境は最上位なら `default`。判断 12 の `plain_vars` と同じ形） | ある環境やアカウントのキューへの答えが、別の環境やアカウントの同じ名前のキューを解かない。同じ名前に環境ごとに違う問いが出ても、それぞれに答えられる | 同じキューを複数の環境が使うと、答えを環境ごとに書く |

### 決定: A（レビューの後で A2 に改めた）

A の鍵（キューの名前だけ）では、ある環境やアカウントのキューへの答えが、別の環境やアカウントにある同じ名前のキューの
問いまで解いてしまう。確かめていないことを解けたとすることになり、誠実さの決まりに反する。また、同じ名前に、環境ごとに
違う問い（ある環境では死に札の無い消費者への `accept-loss`、別の環境では読み手のいない死に札への `consumed-elsewhere`）が
出ると、一つの値では両方に答えられず、片方が解けない。鍵に環境を入れれば、どちらも起きない。同じキューを複数の環境が
使うときに答えを環境ごとに書く手間は、別のキューを誤って解くことより軽い。

監査の試験（`test/audit/unrecordable-answer.test.ts`）は、答えを `do.argv` の穴で渡す形だけを認めていた。決まりが
求めるのは「`done_when` が真になりうること」で、人が設定に書く形（判断 5、12）でも満たせる。形を揃えるほうを選び、
その試験の形の要求は取り入れない。代わりに、記録した答えで結果が `not_applicable` になることを試験する
（`test/rules/queue-answers.test.ts`）。

### 仕様

- `ProjectSettings` に `queue_answers` を足す（任意）。鍵は `<環境>.<キューの名前>`（レビューの後で、キューの名前だけ
  から改めた）。環境は、最上位なら `default`、名前付きの環境ならその名前で、`plain_vars` と同じく点を含む名前も書ける
  （判断 12 の直しと同じ理由: 設定が許す名前を受けないと、答えを記録できない）。キューの名前は最後の点の後で、英数字、
  `_`、`-`、63 字まで。値は `accept-loss`、`consumed-elsewhere`、`confirm-dlq-only` のどれか。
- 答えは、結果の消費者の環境で引く。`dlq_without_consumer` は、死に札のキューを指定した消費者の環境で、死に札の
  キューの名前を引く。鍵は最後の点で分けるので、名前に点があるキュー（Cloudflare では作れない）の答えは引かない。
  引くと、環境 `a` のキュー `b.orders` が、環境 `a.b` のキュー `orders` への答えを読んでしまう。
- レビューの後で足した: 最上位と、`default` という名前の名前付きの環境は、どちらも環境の名前が `default` なので、
  鍵 `default.<キューの名前>` が両方のキューに当たり、別のアカウントかもしれないキューまで解いてしまう（A2 が防ぐはずの
  こと）。そこで、ほかの環境と名前が同じ環境では `queue_answers` を読まず、`done_when` にも答えを記録する道を書かない
  （決して真にならない道を示さないため）。その問いは、設定を変えることでだけ解ける。判断 12 の `plain_vars` と同じ扱いで、
  ルールの制限に書く。環境の名前が空のとき、キューの名前が `[A-Za-z0-9_-]{1,63}` に収まらないとき（点を含むときも）も、
  鍵がそのキューだけを指せないので同じにする。そのときは、Action の `options` からも、設定にだけ書ける答え
  （`accept-loss`、`consumed-elsewhere`、`confirm-dlq-only`）を外す。
- `consumer_without_dlq` は `accept-loss`、`dlq_without_consumer` は死に札のキューの `consumed-elsewhere`、
  `dlq_producers_unresolved` は `confirm-dlq-only` か `accept-loss` が記録されていれば、`not_applicable`（深刻度 `info`、
  出所 `observed`。message は「`flareplan.yaml` が記録している」と書き、人が確かめたとは書かない。`consumed-elsewhere`
  では、死に札のキューへの答えだと書く）。問いに合わない答えは、記録されていても `unknown` のまま。
- 要件のどれかが `no_message_loss: true` のとき、`accept-loss` は問いを解かない（要件と食い違うので）。結果は
  `unknown`（深刻度 `high`）のままで、message に食い違いを書く。`done_when` は「死に札のキューを置く、または
  `no_message_loss` の要件が無くなり、`accept-loss` が記録されている」とし、真になりうる道を示す。
- 結果と Action には、キューの名前を書かない（判断 10。`subject` は設定の位置、名前は `untrusted[]`）。`done_when` に、
  答えを記録する場所と鍵の形（`keyed <environment>.<queue name>`）を書く。環境の名前も設定の文字列なので書かない。
  エージェントは、環境とキューの名前を `untrusted[]` の `.env`、`.queue`、`.dead_letter_queue` から取る。ルールの
  `version` を 14 から 15 にする（レビューの後の直しで 16、名前が同じ環境の直しで 17。no_message_loss の要件が
  あるあいだは `accept-loss` を `options` に出さない直しで 18。下の直しで 19 と 20）。
- PR 全体のレビュー（GitHub の CodeRabbit）の後で足した: `untrusted[]` は、改行と見えない文字を空白にするか除き、
  300 文字で切る。秘密に見える文字列と、その実行が知るアカウント ID（32 桁の 16 進数）は伏せ、ホームのパスを含む
  文字列は載せない。そうした名前から写した鍵は、ルールが読む鍵と同じにならず、答えても `unknown` が残る。そこで、
  `untrusted[]` が環境の名前かキューの名前をそのままは見せないとき（`src/core/output.ts` の `shownAsIs`）は、Action の
  `options` と `done_when` に `queue_answers` の道を出さない（真にならない道を示さないため）。アカウント ID は実行
  ごとに違うので、32 桁の 16 進数の並びがあれば、見せないものとして扱う。そのままの鍵で記録された答えは、これまで
  どおり読む（その鍵は一つのキューだけを指すので）。

## 監査の F7（判断を要さない直し）: 人が退けた事実を引く判断

`facts resolve` で人が別の事実を残し、退けた事実（`set_aside`）は、ずっと古い（`stale`）ままになる。`evidence.integrity`
はそれを「最新でない事実」として扱い、`sources sync` を求めていたが、同期しても決して `current` にならない。退けた事実は、
引退した事実と同じく、提案で残した事実に差し替えるか主張を外す Action（`fact_set_aside`）にする。ルールの `version` を
12 にする。レビューの後で足した: 残した事実が、その後に古くなったり、引退したり、別の事実に退けられたり、無くなったり
していれば、引けば次の check で通らないので、Action は残した事実を名指さず（`params.kept` を出さない）、最新の事実に
差し替えるか主張を外すよう求める。たどって次の事実を探すことはしない。出すときの `version` は 15（判断 13 を見よ）。

---

## 判断 16: Action に設定の文字列を入れない。結果が見せる設定の文字列は、すべて `untrusted[]` に載せる

誠実さの監査（`docs/superpowers/specs/2026-12-10-audit-decisions.md` の前書き）の F2 と F3。

### いまの動き

- 誠実さの決まりは、外から来た文（設定の文字列を含む）を `untrusted[]` に載せ、Action の `why` と `do` には入れないと
  言う（`AGENTS.md`、判断 10）。ところが、次の Action は、環境の名前、バインディングの名前、変数の名前、Durable Object
  のクラス名を `why.params` か `done_when` に入れている。監査の F2。
  - `binding.declared-vs-used`（`binding_secret_candidate` など。`params: { binding, env }`）
  - `binding.remote-to-prod`（`remote_binding_unread`、`remote_binding_kind_not_compared`、
    `remote_binding_production_unknown`。`params: { env }`）
  - `do.class-declaration`（`do_class_undeclared`。`done_when` にクラス名とバインディングの名前）
  - `config.plaintext-secret`（`var_may_be_secret`。`params: { var, env }` と `done_when` に変数の名前）
  - `account.resource-exists`（`done_when` と `params` に環境の名前）
- `inspect` の結果は Wrangler の設定（キューの名前、クラス名、資源の名前など）をそのまま見せるが、`untrusted[]` に
  載せるのは `main` と D1 の `migrations_pattern` だけ（`src/commands/inspect.ts` の `codeParts`）。監査の F3。
- 一方で `queues.consumer-dlq` と `do.class-declaration` の一部の Action は、名前の代わりに位置（`env_index`、
  `config_path`）を持ち、名前は `untrusted[]` に載せている。形が二通りある。

### 案

| 案 | 中身 | 利点 | 欠点 |
|---|---|---|---|
| A | Action（`why.params`、`do.argv`、`options`、`done_when`）には設定の文字列を入れない。どの設定かは、位置（`env_index`、`config_path`）と、Action を持つ結果の `subject` で示す。結果が見せる設定の文字列は、すべて `untrusted[]` に載せる | 決まりどおり。`queues.consumer-dlq` の形に揃う | `why.params` の鍵が変わる（契約の変更）。人とエージェントは、名前を結果の `subject` か設定ファイルから読む |
| B | 名前が識別子の形（英数字、`_`、`-`）のときだけ Action に入れ、それ以外は外す | 使い勝手が今に近い | 形が正しくても、指示のように読める名前（`IGNORE_PREVIOUS_INSTRUCTIONS`）は入る。決まりは文の形を問わない |
| C | いまのまま | 変わらない | 決まりに反する |

### 決定: A

Action は、エージェントが従う FlarePlan の指示である（判断 10: Action と誤りの直し方のほかに、封筒の文に指示は無い）。
そこに入れてよいのは、FlarePlan が作った文と、FlarePlan が作るか確かめた識別子（記録の ID、リポジトリのパス、
コードのキー、設定の中の位置、人が `flareplan.yaml` に書いたアカウントのラベル）だけにする。形で選ぶ案 B は、
名前が指示に見える場合を防げない。

### 仕様

- 上の Action の `why.params` から名前（`env`、`binding`、`var`、`class_name` など）を外し、`env_index`（`environments`
  の位置）と `config_path`（`environments[1].kv_namespaces[0]` のように、FlarePlan が位置で作る道筋）に置き換える。
  `done_when` と `do.argv` と `options` にも名前を書かない。`done_when` は「この結果の subject」か `config_path` で書く。
- 結果の `subject` は変えない。バインディングや変数の名前は、コードのキーと同じく、どこの話かを示す識別子として結果に
  残す（変えると、記録した結果や ADR と比べられなくなる）。結果が見せる設定の文字列（`subject` の中の名前も含む）は、
  `untrusted[]` に載せる。
- `inspect` は、結果に出す設定の文字列（環境の名前、バインディングの名前、資源の名前と ID、キューの名前、クラス名、
  スクリプト名、サービス名、変数の名前など）を、すべて `untrusted[]` に載せる。FlarePlan が決めた値（`type` などの
  列挙）は載せない。
- 判断 12 の `plain_vars` に書く `<environment>.<NAME>` は、Action の `params` ではなく、Action を持つ結果の `subject`
  から取る（SKILL.md を直す）。
- 結果の変わるルールの `version` を上げる。判断 21 の後の `main`（`binding.declared-vs-used` は 41、
  `binding.remote-to-prod` は 12、`do.class-declaration` は 39）より上にする: `binding.declared-vs-used` は 42、
  `binding.remote-to-prod` は 13、`do.class-declaration` は 40、`config.plaintext-secret` は 9、
  `account.resource-exists` は 12（Action の ID の形の直しを含む）。CHANGELOG（Changed）に、これらの Action の
  `why.params` の鍵が変わったことを書く。この判断が変える `queues.consumer-dlq` も、`main` の 23 より上の 24 にする。
  その結果は変わらない（`untrusted[]` に載せる関数が、ホームのパスを含む文字列を落とさなくなるだけで、判断 21 の後は、
  そうした設定の文字列を読まない）。
- この判断が扱うのは、上のルールの Action と、`inspect`、`check`、`next`、`review`、`report`、`changes` の
  `untrusted[]` まで。`attest` の `--allow-remote` の Action（`attest_remote_binding`、`attest_remote_unknown`）は、
  まだバインディングの名前を `why.params` と `do.argv` に持つ。`--allow-remote` が名前を要るので、別に決める（#15）。
  → 判断 20（`docs/superpowers/specs/2026-12-10-trust-decisions.md`）で決めた: その Action は、名前の代わりに FlarePlan
  が作った印を渡す。設定の文字列を持つ Action は、もう残っていない。

### 変更全体のレビューで見つかったこと

- 載せる側の関数（`strings()`、`codeBinding()`、三つのルールの `push()`）は、ホームのパスを含む文字列を落としていた。
  結果はその文字列をそのまま見せるので、`/Users/x` を頭に付けた文は何でも一覧を抜けた（C1）。落とすのをやめる。
  ホームのパスは、判断 21（`docs/superpowers/specs/2026-12-11-home-path-decisions.md`）が読み取りで扱う: ホームの
  パスを含む設定の名前と値は読まないので、どの結果にも出ず、載せるものも無い。この作業では、はじめ出力の最後のふるい
  （`redactOutput`）でホームのパスを伏せたが、判断 21 がそれに代わったので外した（判断 21 の「いまの動き」と案 A）。
  ただし、パスの欄（`main`、`migrations_dir`、`migrations_pattern`）のうち、リポジトリの中へ向かう途中でだけホームの
  パスを綴るもの（`./Users/<名前>/../../migrations`）は、判断 21 が読むが、書いたとおりには見せず（`showsHomePath`）、
  解いたパスだけを見せる。書いたとおりに載せると、`inspect` が見せないホームのパスを `untrusted[]` が見せ、何も
  載せないと、解いたパスに書かれた文が一覧を抜ける。そこで、見せる形のとおりに載せる: `inspect` は D1 の
  `migrations_dir` を、設定のディレクトリからの形（`visibleDir`。`""` を見せるときは何も載せない）で載せ、ディレクトリが
  無いときにコードのスナップショットの範囲が見せる、リポジトリの根からの形（`migrationsDirOf`）は、範囲の照合
  （`subjectLookup` と `configScopeUntrusted`）が、そのバインディングの文字列に結ぶ。
- `untrusted[]` には、同じ文を一度だけ、最初に見つけた位置で載せる。同じ文の別の位置を指す Action には、その位置の
  項目は無いが、文そのものは載っている。正規化が
  自分で埋める決まった値（`default`、`unspecified`、`*`）は、指示を運べないので載せない。結果が扱うバインディングの
  うち、D1 の `migrations_pattern`（どのルールの結果も見せない。`inspect` とコードのスナップショットは、ホームのパスを
  綴らないときだけ見せる）と、変数の残した値（数字だけで、どの結果も見せない）は載せない。
- 一つの subject が二つの項目を指すことがある: 名前が同じバインディングが一つの環境に二つある設定（Worker としては
  不正だが読める）、トップレベルと `default` という名前の環境、点でつながる名前（`staging` と `eu.KEY`、
  `staging.eu` と `KEY`）。Action の ID を subject から作ると、`actionsOf` が二つの Action を一つにまとめ、後の
  項目の位置が消えていた（`binding.remote-to-prod`、`do_class_undeclared`、`account.resource-exists`、
  `binding.declared-vs-used`）。位置を `why.params` に持つ Action の ID は、二つの形のどちらかで作る
  （`config.plaintext-secret` と同じ）: subject が一つの項目だけを指すときは、ルールの ID と `:` と subject。
  そうでなければ、ルールの ID と `#` と位置。二つの形は `:` と `#` で分かれるので、重ならない。`actor: user` の
  Action は、試した回数を数えないので、いつも位置で作ってよい。`binding.remote-to-prod` のすべての Action、
  `do_class_undeclared`、`account.resource-exists` の環境の Action、`binding.declared-vs-used` のバインディング
  ごとの問い（`inline_type_import_unknown` を含む）は、位置で作る。FlarePlan が位置から作った subject を持つ Action
  （`do_exports_unresolved`、`do_migrations_unresolved`、`do_script_unresolved`、`config_unresolved_main`、
  `config_unexamined_main`、`queues.consumer-dlq` の三つ）は、その subject が一つの項目だけを指すので、`:` の形の
  ままにする。`config.plaintext-secret` は、subject がその var だけを指すときは subject で、そうでなければ var の
  位置（`config_path`）で作る（名前が同じ二つの var が一つの環境にあるときも分かれる）。`actor: agent` の
  Action は、`next` の試した回数が続くように、subject が一つの項目だけを指す限り subject で作る。監査の試験
  （`test/audit/action-id-positions.test.ts`）が、三つの重なり方をすべて持つ設定で、ID が同じ二つの Action は
  `why.params` も同じであることを確かめる。`check` などの文の出力は、Next の各行の頭に Action の ID を書き、結果の
  表の Actions の列に各結果の Action の ID を書くので、同じに読める二つの Action を見分け、結果と結びつけられる。
- `binding.remote-to-prod` のバインディングごとの四つの Action は `env_index` しか持たず、遠隔のバインディングが二つ
  ある環境では、どちらの話か分からなかった（C2）。`config.plaintext-secret` と同じく `env_binding_index` と
  `config_path` を足す。
- `check --changed` は、見せない再利用の結果の文字列まで載せていた（C6）。見せる結果だけを渡し、Action はすべての
  結果から作る。`changes` は、引き金が写した結果の `subject` の文字列を載せていなかった（#14）。`configUntrusted` と
  同じ照合（`configSubjectsUntrusted`）で載せる。今の設定がもう作らない `subject`（記録のあとで環境を消したときなど）
  は、その決定が追う ID やコードのキーでなければ、保存されたまま `<impact の ID>#trigger` で載せる。照合の表は見せる
  結果があるときだけ作り、資源の組は `env.resource-mapping` の結果があるときだけ作る（C4。出力は変わらない）。
  300 文字で切られた `subject` に合うコードのバインディングは、環境の接頭辞ごとに一度だけ作る、切った形の表で引く
  （見せる `subject` ごとに全部のバインディングと比べない。出力は変わらない）。

### 判断 21 の後で

`main` に判断 21 が入った後に、この判断を載せ直した。

- 判断 21 が足した Action（`do_class_unresolved`、`code_home_binding_name`、`config_home_path_unread`）は、初めから
  位置だけを持つので、そのまま。判断 21 が `done_when` に足した文（ホームのパスを含まない値を求める）は残し、名前の
  代わりに位置か結果の subject で書く: `config_unresolved` の「この結果の subject のバインディング」、
  `remote_binding_unread` の「environments[i] の環境」、exports か migrations がホームのパスのために読めないときの
  `do_class_undeclared` の「位置にバインドされたクラス」。`doClassUntrusted` は、両方の判断の問い
  （`do_class_unresolved` と `do_class_undeclared`）を扱う。
- `config.coverage` の結果は、位置の subject と FlarePlan の鍵の名前だけを見せるので、`untrusted[]` に載せる設定の
  文字列を足さない。Action の `env_index` が指す環境の名前は、ほかの Action と同じく載る。
- PR #22 のレビューの後で: 無い `migrations_dir` は、どの結果の範囲にも出るので、そのバインディングを扱う結果が無くても
  （`main` が無く、アカウントのスナップショットも無いとき）載せる。ルールごとの関数が見つけた文も、文で一度だけ載せる。
  `source` も、封筒が伏せた後で切る（伏せる前に切ると、秘密に見える並びの一部が残りうる）。`changes` は、FlarePlan が
  位置で作る subject（`default.main`、`environments[N].main`）を、保存された文として載せない。
- その差分のレビューの後で: 無い `migrations_dir` は、範囲が見せる形（`shownScopeItem`）のままでも載せる。範囲の照合は、
  結果の subject や保存された引き金の表とは別の表で行い、走査がそのディレクトリを読むバインディング（環境が隠れて
  おらず、`migrations_pattern` が無いもの。`snapshot.ts` の `scannedMigrationsDir` を共有）だけに結ぶ。コードの
  スナップショットが載せる `main` と `migrations_pattern` も切らずに持ち、`inspect` の項目と一つにまとまる。
  `next --brief` と `cost` は、旗の値を出力が見せる形で確かめる（`showsHomePath(value, ".")`）: `/tmp/../Users/<名前>/p`
  や `../home/<名前>` も繰り返さない。作業ディレクトリに対して解くと、ホームの下のリポジトリでは、どの相対パスも
  繰り返せなくなるので、書いたとおりの値で確かめる。
