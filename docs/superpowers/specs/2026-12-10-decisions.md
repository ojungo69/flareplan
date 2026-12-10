# FlarePlan: 任された判断（2026-12-10）

決めたのは Claude Code（主担当）。オーナーは 2026-12-07 に判断を主担当に任せ（「任せる」）、2026-12-10 に Claude Code へ
「全部任せる」と答えた。判断 3（LICENSE）だけは、オーナーが自分で選んだ。

どの判断も、誠実さの決まり（`AGENTS.md`）を弱めない。行番号は、`main` の `dde3232` のもの。

---

## 判断 1: 手動の見直し条件（`reconsider_when` の `manual`）を、人が判定して記録する

### いまの動き

- 選ばなかった案の `reconsider_when` には、文で書く条件 `{ "manual": "<文>" }` を置ける（`src/core/schema/inputs.ts:73`）。
- `evaluatePredicate` は `manual` を判定しない。常に `not_evaluated` を返す（`src/changes/predicates.ts:112-113`）。
- `check --full` は、手動の条件ごとに `check.manual-condition` の結果を `unknown` で出す（`src/commands/check.ts:28-65`）。
  付く Action は `decision review <DEC>`、`done_when` は「decision DEC is reviewed again」。
- ところが `decision review` は、判断を「reviewed」にするだけで、条件の判定を記録しない（`src/commands/decision.ts:12-43`）。
  `fullReview` も `review` の欄を読まない。
- そのため、この Action をやり遂げても `unknown` は消えず、`check --full` はいつまでも `blocked_on_human` になる。
  これは「unknown には、本当に解消できる Action を付ける」という決まりに反している。
  コードにも `shortcut:` として残っている（`check.ts:21-26`）。

### 案

| 案 | 中身 | 利点 | 欠点 |
|---|---|---|---|
| A | 人だけが使う `decision judge` で、条件ごとに「成り立つ」「成り立たない」を、期限付きで記録する | `done_when` が満たせる。条件ごとに分かれる。期限が来れば、もう一度聞く（設計 §7.1 の「定期の見直し」） | コマンドと記録の欄が 1 つずつ増える |
| B | `decision review` が、手動の条件をまとめて「成り立たない」と記録する | コマンドが増えない | 判断の見直しと条件の判定が混ざる。「成り立つ」を記録できない。条件を見直すたびに、テストも「人が確かめた」に変わる |
| C | `manual` をやめる、または `check --full` から外す | いちばん小さい | 既存の提案が読めなくなる（約束の破壊）。見直しの合図を黙って捨てる |

### 決定: A

`done_when` が実際に満たせる形は、A だけである。B は二つの判断を一つの操作に混ぜ、C は利用者の条件を黙って捨てる。

### 仕様

- コマンド:
  `flareplan decision judge <DEC> --candidate <key> --condition <n> (--holds | --does-not-hold) [--until <YYYY-MM-DD>]`
  - 人だけが実行できる（端末が無ければ `E_NEEDS_TTY`）。エージェントは実行しない。
  - `<n>` は、その案の手動の条件の中での順番（1 から）。`flareplan explain <DEC>` と ADR に出る順と同じ。
  - `--until` は省くと 90 日後。90 日より先は受け付けない（`suppress` と同じ 90 日）。今日より前も受け付けない（今日は受け付ける）。
- 記録: Decision に欄 `condition_reviews` を足す（古い記録には無いので、無ければ空とみなす）。
  1 件は `{ candidate, condition_digest, verdict: "holds" | "does_not_hold", judged_at, valid_until }`。
  `condition_digest` は条件の文のダイジェスト。同じ案と同じ文には、最新の 1 件だけを残す。
  書き込みは台帳の revision を進め、`updated_by` は `human`。
- 判定の読み方（`check --full` と `changes` の両方）:
  - 今日が `valid_until` 以前で、文のダイジェストが一致する判定がある: `holds` は `fired`、`does_not_hold` は `not_fired`。
  - 判定が無い、期限が切れた、または条件の文が変わった: これまでどおり `not_evaluated`。
- `check --full` の結果:
  - `not_fired` は `pass`、`fired` は `fail`、それ以外は `unknown`（いまと同じ）。
  - `unknown` の Action は `decision judge …`（`--holds` か `--does-not-hold` を選ぶ）。
    `done_when` は「a person has judged this condition, and the judgment is valid today」。
  - 結果の版 `rule_version` を 1 から 2 に上げる。
- `changes`: `holds` の判定は `fired` になり、ほかの条件と同じく影響（ChangeImpact）として記録される。
  その後は既存の `change triage` の流れに乗る。判定は案ごとなので、影響も案ごとに記録し、その ID には有効な `holds` の判定（案と判定の時刻）のダイジェストを含める。
  そのため、仕分けた後にあらためて `holds` と判定すると、新しい影響として記録される。ほかの案の判定が期限切れになっても、仕分け済みの影響は変わらない。
- 同じ案に同じ文の条件が複数あれば、1 つの条件として扱う。判定はそのすべての位置に及び、`decision judge` の結果はすべての位置を挙げる。
- `check --full` で `fail` になった条件の Action（`changes` で影響を記録して仕分ける）は、いまの判定の影響が仕分けられたら消える。
  `fail` 自体は、判定の期限まで残る。
- `review` で決定を記録し直しても、案と条件の文が変わらない判定は引き継ぐ（判定は提案ではなく、世の中の状態についてのものだから）。
  文が変わった条件の判定と、期限が切れた判定は落とす。
- superseded と deprecated の決定は、見直されない（`changes` も扱わない）。`decision judge` は受け付けず、`check --full` も条件を出さない。
- 日付は UTC。`--until` は今日から 90 日後までの日付で、判定はその日の終わりまで有効。
- 条件の文は、エージェントが書いたものなので、`check --full` と `decision judge` では `untrusted[]` にだけ出す。
  `changes` の結果（ChangeImpact）は、ほかの条件と同じく `trigger` に条件をそのまま持つ（台帳の記録が、どの条件の影響かを示すため。
  選ばなかった理由など、エージェントが書いたほかの文も結果に出る）。そのうえで、同じ文を `untrusted[]` にも出し、エージェントの文であることを示す。

### 試験（先に書く）

- 端末が無いと `E_NEEDS_TTY` で止まり、何も書かない。
- `--does-not-hold` の後、`check --full` はその条件を `pass` にし、`blocked_on_human` でなくなる。
- `--holds` の後、`check --full` は `fail`、`changes` は影響を記録する。
- 期限の翌日、または条件の文が変わった後は、`unknown` に戻る。
- 90 日より先や過去の `--until`、無い案や無い番号は `E_VALIDATION` で止まる。

---

## 判断 2: 7 日を過ぎた、完全なアカウントの一覧

### いまの動き

- 一覧が 7 日より古い（または日時がおかしい）ことは、`snapshotStaleness` が判定する（`src/collect/account/inventory.ts:18-50`）。
- ルールによって扱いが違う。

| ルール | 7 日を過ぎた完全な一覧での結果 |
|---|---|
| `snapshot.coverage`（`src/rules/snapshot-coverage.ts:102-111`） | `unknown`、鮮度 `stale`、取り直しの Action |
| `account.resource-exists`（`src/rules/account-resource-exists.ts:253-279`） | 見つかれば `pass`、無ければ `fail`（数えられる fail）、鮮度 `stale` |
| `binding.declared-vs-used` の配備の判定（`binding-declared-vs-used.ts:87-95`） | 分からない扱い（`unknown`） |

- つまり、8 日前の一覧に無かった資源を「無い」と `fail` にし、終了コード 1 に数えている。その後に作られていれば誤りになる。
- 7 日の決まりは、どの文書にも書かれていない。

### 案

| 案 | 中身 | 利点 | 欠点 |
|---|---|---|---|
| A | アカウントの「いまの状態」を言うルールは、7 日を過ぎた一覧では `unknown`（鮮度 `stale`、取り直しの Action）にそろえる | 古い証拠から「ある」も「無い」も言わない。数える fail が古いデータから出ない。ルールの間で食い違わない | 古い一覧の中身は、`pass` や `fail` ではなく説明の文に残る |
| B | すべて `pass` か `fail` のままにし、鮮度 `stale` と取り直しの Action を付ける | 状態と鮮度を別の軸に保つ考えに、いちばん素直 | 状態だけを読むエージェントが、古い一覧から「無い」と報告する。古い fail が終了コード 1 になる |
| C | A に加え、日数を `flareplan.yaml` で変えられるようにする | 使う人が決められる | 設定が増える。いまは求められていない |

### 決定: A

誠実さの決まりは「確かめていないものを、ある・無いと言わない」である。アカウントは日々変わるので、7 日を過ぎた一覧は、いまの状態の証拠にならない。
状態と鮮度は、これからも別の軸として出す。鮮度 `stale` が、`unknown` の理由を示す。
文書の事実のように変わりにくい証拠は、これまでどおり `pass` と鮮度 `stale` を組み合わせてよい。
この区別は、証拠の変わりやすさによる。

### 仕様

- `account.resource-exists`: 7 日を過ぎた完全な一覧（日時がおかしいものも含む）では、`unknown`、鮮度 `stale`。
  Action は `snapshot.coverage` と同じ取り直し（`inspect --account`）。説明の文には、その一覧で見つかったか、見つからなかったかを残す。
  版を 9 から 10 に上げる。
- `snapshot.coverage` と `binding.declared-vs-used` は、いまのまま。
- README、SKILL.md、設計書に、7 日の決まりを書く。

### 試験（先に書く）

- 8 日前の完全な一覧で、資源がある場合も無い場合も `unknown`、鮮度 `stale`、取り直しの Action が付き、数える fail が無い。
- 取り直した一覧では、これまでどおり `pass` と `fail` になる。

---

## 判断 3: LICENSE

| 案 | 利点 | 欠点 |
|---|---|---|
| Apache-2.0 | 特許の許諾がある。貢献も同じ条件で入る（第 5 条）。Cloudflare の workers-sdk や skills と同じ系統 | 本文が長い。NOTICE の決まりがある |
| MIT | 短く、広く知られている | 特許の許諾が無い |
| MIT OR Apache-2.0 | 使う人が選べる（wrangler と同じ） | ファイルが 2 つになり、説明が増える |

**決定: Apache-2.0**（2026-12-10 にオーナーが選んだ）。著作権者は人の名前を出さず「The FlarePlan authors」とする。
同梱する第三者の素材（Cloudflare の文書の抜粋は CC BY 4.0、テンプレートは MIT、wrangler のスキーマは MIT OR Apache-2.0）は、`NOTICE` に出典とライセンスを書く。
実施は PR「oss/foundation」で行う。

---

## 判断 4: 書き込めない状態ルートのエラーコード

### いまの動き

- 台帳を確かめる `verify()` がロックを作れないと（`EROFS`、`EACCES`、`EPERM`）、`E_LOCKED`（`got: "lock_unwritable"`）を出す。
  終了コードは 3（`src/core/ledger.ts:278-292`、`src/core/errors.ts:47-51`）。
- 終了コード 3 は、文書では「revision の衝突。読み直して再試行」となっている（README、SKILL.md、設計 §13.2）。
  書き込めない場所で再試行しても、直らない。
- 書き込む側（`start` など）では、ロックのファイルを作るところで生のエラーが出て、`E_INTERNAL`（終了コード 5）になる。
  2026-12-10 に、書き込めない `.flareplan/` で試して確かめた。
- `E_LOCKED` は、ほかの FlarePlan がロックを持っているときにも使う（`src/core/lock.ts:118-132`）。こちらは正しい。

### 案

| 案 | 中身 | 利点 | 欠点 |
|---|---|---|---|
| A | 新しいコード `E_NOT_WRITABLE`（終了コード 2）を、ロックを作れないすべての場所（確かめるときと書くとき）で出す | 原因と直し方がはっきりする。読むときも書くときも同じになる。2 は「入力か環境を直してから、もう一度」の意味に合う | エラーコードが 1 つ増える（約束への追加） |
| B | `E_LOCKED` のまま、この場合だけ終了コードを 2 にする | コードが増えない | 同じコードで終了コードが 2 通りになる |
| C | いまのまま、文書に「3 はロックにも使う」と書く | 変更が無い | 再試行という助言が、この場合は誤り。書く側の `E_INTERNAL` も残る |
| D | 書き込めない状態ルートは、ロックなしで確かめる | 読み取り専用のチェックアウトでも `check` が動く | 書き込める別のプロセスが途中で書き換えると、壊れた読み方になる。確かめの正しさをロックに頼っている設計を崩す |

### 決定: A

利用者が受け取るべき知らせは「ここには書けない。書ける場所を使うか、権限を戻す」であり、これは衝突でも内部エラーでもない。
D は便利だが、別の、大きな変更になる。今回はしない。

### 仕様

- `ERROR_CODES` に `E_NOT_WRITABLE` を足す。終了コードは 2。
- ロックのファイルを作るときの `EROFS`、`EACCES`、`EPERM` は、すべて `E_NOT_WRITABLE` にする。
  対象は、リポジトリの状態ルートの台帳のロックと、私的な置き場所（`$FLAREPLAN_HOME`）のロック。
  `path` はロックの場所、`got` は `not_writable`。
  `fix` は利用者の Action（書ける状態の置き場所を使うか、持ち主が権限を戻す）。`done_when` は「元のコマンドがロックを作れる」。
- `explain-code E_NOT_WRITABLE` に、英語と日本語の説明を足す。
- 文書の終了コードの説明を直す: 3 は「revision の衝突、またはほかの FlarePlan が持つロック」。
  README の「限界」の `E_LOCKED` の記述も直す。

### 試験（先に書く）

- 書き込めない台帳で、`verify` と `check` は `E_NOT_WRITABLE`、終了コード 2。
- 書き込めない台帳で、書き込むコマンドも `E_NOT_WRITABLE`、終了コード 2（`E_INTERNAL` ではない）。
- ほかのプロセスが持つロックは、これまでどおり `E_LOCKED`、終了コード 3。
- `explain-code` が、すべてのコードを説明する（既存の試験が新しいコードも見る）。

---

## 判断 5: Wrangler の設定ファイルを 1 つに決められないとき（引き継ぎメモの 6）

### いまの動き

- 設定の候補が無い、2 つ以上ある（`dist/` に生成されたものなど）、探索が途中で止まった、名前を指定したファイルが読めない。
  この 4 つのどれでも、Action のひな形は `config_unreadable` になる（`src/rules/binding-declared-vs-used.ts:70-80`）。
- 候補が複数あるときに「設定が壊れている」と読めてしまう。
- 同じ Action は 3 つのルールから出る。そのうち 2 つは、コードの一覧（候補の一覧がある場所）を読まない。
  読むと、コードを変えるたびにルールを走らせ直すことになるため（`snapshot-coverage.ts:63-64`）。

### 案

| 案 | 中身 | 利点 | 欠点 |
|---|---|---|---|
| A | 原因ごとにひな形を分ける（無い、複数、読めない、探索が途中） | いちばん細かい | 3 つのルールのうち 2 つは原因を知らない。同じ Action の ID でひな形が食い違う。知るためにコードの一覧を読ませると、再利用が壊れる |
| B | `flareplan.yaml` に `config:` があるかで分ける。あれば `config_unreadable`（指定したファイルが読めない）、無ければ `config_not_chosen`（1 つに決められない。`config:` で指定する） | どのルールも同じ入力（`flareplan.yaml`）から同じひな形を出せる。複数のときの誤読が消える。候補の一覧は、いまどおり `options` に出る | 「無い」と「複数」は同じひな形のまま |
| C | いまのまま | 変更が無い | 誤読が残る |

### 決定: B

A の細かさは、再利用の仕組みと食い違う。B で、引き継ぎメモが挙げた誤読（「壊れている」と読める）は消える。
「無い」か「複数」かは、`options`（候補のファイル）の有無で分かる。

### 仕様

- `configUnreadableAction` は、`flareplan.yaml` の `config:` が無ければ、ひな形を `config_not_chosen` にする。
  ある場合は `config_unreadable` のまま。ID、種類、`argv`、`done_when` は変えない。
- 結果が変わるルールの版を上げる: `binding.declared-vs-used`、`snapshot.coverage`、`account.resource-exists`（判断 2 と合わせて 1 回）。
- README と SKILL.md に、`config:` での指定の仕方と、このひな形を書く。

### 試験（先に書く）

- 候補が 2 つ（`wrangler.jsonc` と `dist/wrangler.json`）で `config:` が無いと、3 つのルールすべてで `config_not_chosen`。
  `binding.declared-vs-used` の Action には、候補が `options` として付く。
- 読めないファイルを `config:` で指定すると、`config_unreadable`。

---

## 変えないこと

- 誠実さの決まりと、`AGENTS.md` の境界。
- ほかの FlarePlan がロックを持つときの `E_LOCKED` と終了コード 3。
- 文書の事実の鮮度（`pass` と `stale` の組み合わせ）。
- MCP サーバーは今回も作らない（設計 §13.5 で任意。依存と攻撃面が増える。CLI と Skill で、Claude Code と Codex は使える）。
