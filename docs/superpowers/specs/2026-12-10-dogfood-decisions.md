# FlarePlan: 公開した 0.1.0 を使って見つかったことで決めたこと（2026-12-10）

決めたのは Claude Code（主担当、`AGENTS.md` の「Design decisions」）。オーナーは 2026-12-10 に「全部任せる。強化できる点、
改善点、設計の見直しを、全力で最高のものにして」と頼んだ。そこで、npm に公開した 0.1.0 を、まっさらな環境で新しい利用者
（README と SKILL.md だけを読むエージェント）として最後まで使い（要件 → 判断 → コードの変更 → `attest`）、つまずいた所を
記録した。そのうち、コマンドの約束（設定の項目、ルールの意味、コマンド）を変えるものを、ここに記録する。

この記録は、実装の前に書いた。どの判断も、誠実さの決まりを弱めない。行番号は、`main` の `4f357a7` のもの。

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
- `config.plaintext-secret` は `settings` も読む（`reads` に足す）。`plain_vars` に並んだ `var` は `not_applicable`
  （深刻度 `info`、出所 `observed`、message は「`flareplan.yaml` の `plain_vars` に並び、秘密ではないと記録されている」。
  FlarePlan が確かめたのは記録があることだけなので、人が確かめたとは書かない）。並んでいない `var` は、
  これまでどおり `unknown`。結果が変わるので、ルールの `version` を 2 から 3 にする。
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
| A | 選ばなかった候補だけが引いたコード鍵は、判断を記録したときに見つかっていれば（判断の `deps.code` にあれば）、いま見つからなくても `fail` に数えない。message に「判断の後に変わった」として件数と鍵を書く。一度も見つからなかった鍵は、これまでどおり `fail`。`review --rebase` と判断の更新では、選ばなかった候補が引いて、いまは見つからない鍵の digest を、前の記録から引き継ぐ | 判断を実装しても `fail` にならない。作り話や打ち間違いの鍵は、これまでどおり見つかる。根拠を消さずに済む | 選ばなかった候補のコードが消えたことは、`fail` ではなく message でだけ知らせる |
| B | 現状維持（`kind: status-quo`）の候補だけを調べない | 単純 | 判断のときから無い鍵（作り話）も通る。ほかの選ばなかった候補で同じことが起きる |
| C | いまのまま（実装したら、根拠を消すか判断を作り直す） | 約束が変わらない | 判断を実装するたびに `fail` になり、記録を書き換えるよう促す |

### 決定: A

区別に要る材料（判断を記録したときに鍵が見つかったか）は、判断の `deps.code` にすでにある。消えた鍵を「判断の後に
変わった」と事実どおりに書き、作り話の鍵は見逃さない。選ばなかった候補を退けた理由は、その候補が見直しの条件
（`reconsider_when`）で見張るものであり、根拠のコードが消えたことでは変わらない。

### 仕様

- 選んだ候補（`selected`）の主張と、選んだ候補についての判定が引いた鍵は、これまでどおり（見つからなければ `fail`）。
  現状維持を選んだ判断では、現状維持の根拠は選んだ候補の根拠なので、消えれば `fail`。
- 選ばなかった候補の主張と、その候補についての判定だけが引いた鍵で、いま見つからないもの:
  - 判断の `deps.code` にあれば、`fail` に数えない。message に「`<n>` code keys cited only by candidates not selected
    changed after the decision was recorded」と鍵（5 つまで）を書く。ほかの参照がすべて解決すれば `pass`。
  - `deps.code` に無ければ、これまでどおり見つからない鍵として `fail`。
  - 走査できなかったファイルの鍵は、これまでどおり `unknown`。
- `review --rebase` と判断の更新では、選ばなかった候補だけが引いて、いまは見つからず、前の記録の `deps.code` にある鍵の
  digest を引き継ぐ。引き継いだ digest は、判断の後にコードが変わったことを示す、静かな（知らせない）`code_changed` の
  影響の記録を一つ残す。これは事実どおりの記録で、知らせは増えない。
- ルールの `version` を 10 から 11 にし、制限（`limitations`）と `docs/rules.md` に書く。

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

### 決定: A

監査の試験（`test/audit/unrecordable-answer.test.ts`）は、答えを `do.argv` の穴で渡す形だけを認めていた。決まりが
求めるのは「`done_when` が真になりうること」で、人が設定に書く形（判断 5、12）でも満たせる。形を揃えるほうを選び、
その試験の形の要求は取り入れない。代わりに、記録した答えで結果が `not_applicable` になることを試験する
（`test/rules/queue-answers.test.ts`）。

### 仕様

- `ProjectSettings` に `queue_answers` を足す（任意）。鍵はキューの名前（英数字、`_`、`-`、63 字まで）、値は
  `accept-loss`、`consumed-elsewhere`、`confirm-dlq-only` のどれか。
- `consumer_without_dlq` は `accept-loss`、`dlq_without_consumer` は死に札のキューの `consumed-elsewhere`、
  `dlq_producers_unresolved` は `confirm-dlq-only` か `accept-loss` が記録されていれば、`not_applicable`（深刻度 `info`、
  出所 `observed`。message は「`flareplan.yaml` が記録している」と書き、人が確かめたとは書かない）。問いに合わない答えは、
  記録されていても `unknown` のまま。
- 要件のどれかが `no_message_loss: true` のとき、`accept-loss` は問いを解かない（要件と食い違うので）。結果は
  `unknown`（深刻度 `high`）のままで、message に食い違いを書く。`done_when` は「死に札のキューを置く、または
  `no_message_loss` の要件が無くなり、`accept-loss` が記録されている」とし、真になりうる道を示す。
- 結果と Action には、キューの名前を書かない（判断 10。`subject` は設定の位置、名前は `untrusted[]`）。`done_when` に、
  答えを記録する場所を書く。ルールの `version` を 14 から 15 にする。

## 監査の F7（判断を要さない直し）: 人が退けた事実を引く判断

`facts resolve` で人が別の事実を残し、退けた事実（`set_aside`）は、ずっと古い（`stale`）ままになる。`evidence.integrity`
はそれを「最新でない事実」として扱い、`sources sync` を求めていたが、同期しても決して `current` にならない。退けた事実は、
引退した事実と同じく、提案で残した事実に差し替えるか主張を外す Action（`fact_set_aside`）にする。ルールの `version` を
12 にする。
