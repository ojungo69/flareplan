# FlarePlan: 誠実さの監査で見つかったことで決めたこと（2026-12-10）

決めたのは Claude Code（主担当、`AGENTS.md` の「Design decisions」）。オーナーの「全部任せる。強化、改善、設計の見直しを全力で」を
受けて、誠実さの決まり（`AGENTS.md` の Honesty rules）を破る所を探す監査を、独立したエージェントで行った。見つかったことは、
どれも失敗する試験（`test/audit/`）で示されている。そのうち、決まりの読み方が二通りあり、コマンドの約束（終了コード、状態）を
変えるものを、ここに記録する。ほかの見つかったこと（決まりに反するのがはっきりしているもの）は、決定を要さず直す。

この記録は、実装の前に書いた。どの判断も、誠実さの決まりを弱めない。行番号は、`main` の `4f357a7` のもの。

---

## 判断 17: `--strict` でも、人が記録した `fail` を数える

### いまの動き

- `check --strict` は、`fail` のうち、登録された reviewed のルールのものだけを数える（`src/rules/index.ts:11-12`）。設計の
  §13.2 の「`--strict` では reviewed のルールだけ」による。draft のヒューリスティックのルールの `fail` を、門として数えないため。
- `check.manual-condition`（人が `decision judge` で「成り立つ」と判定し、取り扱いを決めた手動の条件）は、登録されたルールでは
  ない。そのため `--strict` を付けると、人が記録した `fail` が数えられず、終了コードが 1 から 0 になる
  （`src/commands/check.ts:167-168` が救うのは、台帳の問題だけ）。監査の F9。

### 案

| 案 | 中身 | 利点 | 欠点 |
|---|---|---|---|
| A | 人が記録した `fail`（`check.manual-condition`）は、台帳の問題と同じく、`--strict` でも必ず数える | `--strict` は未熟なルールを門から外すためのもので、人の判断を外すためのものではない。人の判断が門を通り抜けない | 設計の §13.2 の文面（「reviewed のルールだけ」）に、例外が一つ増える |
| B | いまのまま | 文面どおり | 人が「この条件は成り立つ（判断を見直す）」と記録しても、`--strict` の門が通る。決まり「確かめていないものを pass と言わない」に反する |
| C | `check.manual-condition` を reviewed のルールとして登録する | 数え方が一つで済む | ルールではないもの（人の判断）に成熟度を与えることになり、意味がずれる |

### 決定: A

`--strict` の目的は、draft のヒューリスティックの誤検知で門を止めないことにある。人が記録した判断は誤検知ではない。台帳の
問題（手で書き換えた記録）と同じく、成熟度を持たないものとして、常に数える。

### 仕様

- `hasCountedFail`（または `check` の判定）で、`rule` が `check.manual-condition` の `fail` は、`--strict` のときも数える。
- 手動の条件を評価するのは `check --full` だけなので、人が記録した `fail` を数えるのは `check --strict --full`。`--full`
  を付けない `check` は、いままでどおり手動の条件を評価しない（`fullReview` をいつも走らせると、手間と出力の約束が
  変わるので、変えない）。
- 仕分け（`change triage`）は、エージェントの判定で、人の判定ではない。成り立つと判定した条件は、仕分けた後も、判定が
  有効な間は、人が判定し直して成り立たないとする（`decision judge … --does-not-hold`）か、判断が superseded になるまで
  `fail` のまま。判定の期限が過ぎれば、判定の前と同じく `unknown` に戻る。仕分けた後は、仕分けを求める Action の代わりに、
  判定し直す Action（`manual_reconsider_condition`。最初の判定と同じく、どちらの判定も選べる）を付ける。Action が残るので、
  そのときの `check --full` の終了コードは 1 から 4 になる（`--allow-needs` を付ければ 1）。
- 設計の §13.2 の「`--strict` では reviewed のルールだけ」に、「人が記録した `fail` は常に数える」を足す。README の終了コードの
  説明も同じにする。

---

## 判断 18: `report` は、`check` と同じ Action を返す

### いまの動き

- `report` は、決定ごとの結果（`unknown` や `fail` を含む）を本文に載せるが、封筒の `actions` は空にしている
  （`src/commands/report.ts:53-54`）。そのため状態は `complete`、`done: true`、終了コード 0 になる（`src/core/output.ts:51-59`）。
  終了コード 0 は `report.ts:22-23` に書いてあるが、`done: true` は書いていない。
- 本文に `unknown` が残っているのに、封筒が「終わった」と言う。エージェントは `done` を見て止まりうる。監査の F12。

### 案

| 案 | 中身 | 利点 | 欠点 |
|---|---|---|---|
| A | `report` は `check` と同じ Action を返す。`unknown` などの Action が残れば `needs_input`（人を待つ Action があれば `blocked_on_human`）、終了コード 4。`--allow-needs` を付けると、数えた `fail` があれば 1、なければ 0。Action が無いときは、数えた `fail` があれば 1 | ほかのコマンドと同じ約束になる。封筒が、本文と食い違わない | `report` の終了コードが、いつも 0 ではなくなる。報告をスクリプトで作る人は `--allow-needs` を足す |
| B | Action は空のまま、`done` だけを `false` にする | 終了コードが変わらない | `done` と状態と終了コードの関係が、`report` だけ例外になる |
| C | いまのまま | 変わらない | 本文に `unknown` があるのに `done: true`。決まりに反する |

### 決定: A

封筒の約束（状態、`done`、終了コード）は、どのコマンドでも同じにする。報告を作るのは成功しても、報告の中身が「まだ確かめて
いないことがある」と言うなら、封筒もそう言う。報告を作るだけのスクリプトには、`--allow-needs` がある。

### 仕様

- `report` は、`check` と同じ結果から Action を集めて封筒に入れる（本文の形式は変えない）。終了コードの決め方は `check` と同じ。
- `report.ts` の終了コードの説明、README のコマンドの表、`report --help`、CHANGELOG（Changed）に書く。README の例
  （`flareplan report --format html > report.html`）は、そのままでも報告は書かれる（終了コード 4 でも出力は出る）ので、
  終了コードについて一言添える。

---

## 決定を要さない直し（監査の F1、F4、F5、F6、F8、F10）

どれも、誠実さの決まりに反することがはっきりしていて、決まりを守る直し方がほかに無いので、案を並べずに直した。
結果の変わるルールの `version` は上げた。

- F1: 要件がつなぐコードのファイルを走査が読めなかったとき（構文の誤り、読む権限が無い）、`kv.atomic-requirement`、
  `d1.check-then-act`、`kv.flag-propagation` は何も返さず、`check` が `complete` と言えた。読めなかったファイルにある、
  つながった鍵ごとに `unknown`（Action は `code_not_examined`）を返す。走査が不完全なら「無い」とは言わない。
- F4: `kv.flag-propagation` は、要件が伝わりの上限を答えていない（`undefined`）とき、それを「上限なし」（`null`）と
  同じに扱い、合格させていた。答えていない間は `unknown` にし、上限を問う Action（`requirement_semantics_missing`）を
  付ける。要件の能力（capabilities）が問いを出さない場合も問う（`req answer` は能力を問わずに答えを受け取る）。
- F5: 報告と ADR は、強い合格の後にコードか試験が変わっても「合格、強い」と書いていた。`next` と `explain` と同じ判定
  （`obligationCurrent`）で、古くなった合格を `stale` と書く。報告の JSON の `passed` は、いまのコードを証明する強い
  合格だけを数え、`stale` の数を足す（結果の形が変わるので、CHANGELOG の Fixed に書いた）。主張がそのコードを引いて
  いない強い合格は、ルールと同じく証明に数えず、`uncited` と書いて数える（何も変わっていないので `stale` とは呼ばない。
  F6）。報告と変更の影響は、選ばれなかった候補の合格や、終わった判断（rejected、deprecated、superseded）の合格も見るので、
  モデルは、免除されていないすべての義務の試験の、いまのダイジェストを読む（読まないと、何も変わっていないのに `stale`
  になる）。
- F6: 判断の主張が試験の対象のコードを引いていないとき、合格した実行を「古い」と呼び、直らない Action を出していた。
  「引いていない」（`uncited`）を別の状態にし、判断がそのコードを引くよう求める Action（新しいテンプレート
  `obligation_code_uncited`、種類は既存の `resolve_conflict`）を出す。Action の種類は増やしていない。`next`、`explain`、
  報告、変更の影響も同じ判定（`obligationCurrent` の理由 `uncited`。義務の対象は、走査したコードの事実から、ルールと
  同じ照合で求める）を使う。`next` と `explain` は `attest` ではなくこの Action を求め、報告と変更の影響は `uncited` と書く。
- F8: 負の対照を登録していない義務の弱い合格に、`attest` を求め続けていた（`attest` は登録の無い対照を走らせない）。
  `next` と同じく、対照を足すための `review` を求める。
- F10: 変更の影響の `remaining_concerns` は、合格した義務をすべて外していた。弱い合格、古い合格、引いていない合格は残す。

