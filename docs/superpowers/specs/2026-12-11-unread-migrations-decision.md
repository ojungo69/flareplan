# FlarePlan: 読まなかった D1 のマイグレーションの扱い（2026-12-11）

決めたのは Claude Code（主担当、`AGENTS.md` の「Design decisions」）。規則の意味（`d1.check-then-act` が `fail` を
出す条件）と、コードのスナップショットの事実の欄を変えるので、実装の前にここに書く。issue #17 の前半を扱う。

---

## 判断 22: マイグレーションを読まなかった D1 のバインディングのスキーマは「空」ではなく「分からない」とする

### いまの動き

- コードの走査（`src/collect/code/snapshot.ts` の `readMigrations`）は、D1 のバインディングごとに、マイグレーションを
  再生した表（`tables`）と制約（`byBinding`）を作る。`d1.check-then-act` の事実は、そこから UNIQUE による緩和
  （`unique_constraint`）や、分からないという印（`conflict_trigger_unknown` など）を受ける。
- 読まなかったことを表すのは、判断 21 の `migrations_dir: ""`（ホームのパスか、文字通りの空文字）だけ
  （`unreadDir`: 制約もトリガーも分からない）。ほかの読まなかったバインディングは、何も読んでいないのに
  「表の無い、空のスキーマ」（`emptyDir`）になる。
  1. `d1_databases` を読み切れない環境（`d1MigrationsHidden`: 展開や計算された部分、文字列でないバインディングの
     名前、`__proto__` の鍵、Wrangler が読まない形）のバインディング。その環境に名前の書かれていないバインディング
     は、ほかの環境で読んだディレクトリの制約をそのまま受ける。読めない部分が、そのバインディングを宣言しうるのに。
  2. `migrations_pattern` を書いたバインディング（グロブは照合しない）。
  3. 環境ごとに違うディレクトリを読むバインディング（`dirs.size > 1` の近道）。
  4. 書いた `migrations_dir` のディレクトリが無いもの。
  5. 一部しか読めなかったディレクトリ（一覧の誤り、シンボリックリンク、鍵にできない名前、ファイル数の上限、
     読めないファイル、大きすぎるファイル）。
- そのため、要件が結ばれた check-then-act は、読んでいない UNIQUE が競合を防ぎうるのに `fail` になる（issue #17。
  1〜5 のすべてを `main` で確かめた）。
- `unreadDir` の印は、書き込みが INSERT のときにしか効かない（`withUniqueMitigation` の `triggerRisk` と
  `schemaRisk`）。SELECT の後の UPDATE は、判断 21 の `""` でも `fail` になる（`main` で確かめた）。
- 1 は、設定の読み取りが範囲に `<設定>#d1_databases` を載せるが、走査の穴（`codeScanGaps`）に数えない。そのため、
  読まなかったマイグレーションの代わりに、登録したテストの `pass` が立ちうる。2、`""`、4、5 は、もとから穴に数える。

### 案

| 案 | 中身 | 長所 | 短所 |
|---|---|---|---|
| A | `emptyDir` を `unreadDir` に替えるだけ | 変更が小さい | 印は INSERT にしか効かず、UPDATE は `fail` のまま。Action は証明のテストのものだけで、原因（パターン、無いディレクトリなど）を直す道を示さない |
| B | 規則が、設定（`m.config`）と走査の範囲（`scope.not_examined`）から、読まなかった理由を推し量る | スナップショットの形が変わらない | 一部しか読めなかったディレクトリは、範囲の文字列から結べない（上限の印やホームのパスのファイルは、ディレクトリを書かない）。走査の判断を二か所で持つ |
| C | 走査が、読まなかった所を `d1.check-then-act` の事実に持たせる（`migrations_unread`: 理由と、設定の中の位置）。規則は、これがあれば書き込みの形によらず `unknown` にし、理由に合う Action を出す | ディレクトリをどこまで読めたかを知る走査が、そのまま規則に渡す。書き込みの形や文の長さによらない | 事実の欄が増える（コードのスナップショットの形の追加）。該当する事実のあるスナップショットは、ダイジェストが変わる |

### 決定: C

読まなかったことは、無いことではない。どこを読まなかったかは走査だけが知るので、事実に持たせる。A は UPDATE の
`fail` が残り、B は推し量りになる。

### 仕様

- 読まなかった所は、理由と位置で表す。位置は FlarePlan が位置で作る道筋で、設定の文字列を含まない（判断 16）。
  名前付きの環境では `environments[i].` で始まる。
  - `config_hidden`: `d1MigrationsHidden` の環境。読めない部分がどの名前のバインディングも宣言しうるので、その環境に
    名前の書かれていないものも含め、すべての D1 のバインディングに付ける。位置は `d1_databases`。
  - `pattern`: `migrations_pattern` を書いた項目。位置は `d1_databases[j].migrations_pattern`。
  - `path_unread`: `migrations_dir` が `""`（判断 21）。位置は `d1_databases[j].migrations_dir`。
  - `dir_missing`: 書いた `migrations_dir` のディレクトリが無い。位置は `d1_databases[j].migrations_dir`。
  - `dir_partial`: ディレクトリを一部しか読めなかった。書いていない既定のディレクトリも同じ。位置は、書いていれば
    `d1_databases[j].migrations_dir`、既定なら `d1_databases[j]`。
  - `dirs_differ`: 環境ごとに違うディレクトリを読む。位置は、ディレクトリを読む項目ごと。
  - 一つの項目には一つの理由（`config_hidden`、`pattern`、`path_unread`、ディレクトリの状態の順）。`dirs_differ` は
    ほかと重なりうる。
- 空と分かったものは、そのまま空とする: 書いていない既定のディレクトリが無いか、`.sql` が無いとき（§8.1）。書いた
  `migrations_dir` のディレクトリがあって `.sql` が無いときも、全部を読んだので空と分かったものとする。無い
  ディレクトリを作るよう求めた後、作った空のディレクトリを同じ `unknown` に戻さないため。
- 読まなかった所のあるバインディングのスキーマは、判断 21 と同じく分からない（`unknownSchema`、
  `unknownTriggers`）。制約は渡さない（`unique_constraint` は付かない）。トリガーも分からないので、判断 21 の `""` と
  同じく、INSERT の緩和（`checks_changes`、`on_conflict`、`returning` など）は残さない。これまで何も言われなかった、
  確かめ付きの `INSERT OR IGNORE` や `ON CONFLICT DO NOTHING` も、1〜5 では `unknown` になる（読まなかった
  ディレクトリのトリガーや制約の有無で、競合の結果が変わるため）。`pattern` のように走査の穴にもなる理由では、
  原因を直すまで、登録したテストでも確かめられない。
- `d1.check-then-act` の事実に `migrations_unread`（理由、`env_index`、`config_path` の一覧）を付ける。規則は、緩和の
  無い事実（`fail` になりうるもの）にこれがあれば、書き込みが INSERT でも UPDATE でも、文が長すぎても、要件が結ばれて
  いても `unknown` にする。メッセージは、マイグレーションを読み切っていないので、UNIQUE の制約やトリガーが二つの
  書き込みの両方の成功を防ぐかは分からない、と言う。
- 緩和の残る事実は、これまでどおり何も言わない。`meta.changes` を確かめる条件付きの UPDATE は、マイグレーションを読んでも
  読まなくても緩和を残す。その安全はスキーマによらず、FlarePlan は、どちらの場合も、それを取り消しうる UPDATE の
  トリガーを扱わない（読んだマイグレーションにあるトリガーでも同じ）。UPDATE のトリガーの穴は issue #27 で扱う。
  INSERT の緩和を残さないのは、上の項目のとおり、読まなかったトリガーや制約が、競合の結果そのものを変えるため。
- Action は理由ごとに一つ（`ask_user`、`actor: user`、`check` を走らせる）。`params` は `env_index` と
  `config_path` だけ（`dirs_differ` は位置の一覧と、その数）。ID は位置で種をまく（`d1.check-then-act#<位置>`。
  判断 16）。単一の勝者（または不可分な条件付きの書き込み）を求める要件（`ATOMIC_CAPS`）が結ばれていれば、その
  すべてを止める（`blocking`。`linkedButNotExamined` と同じ。同じ ID の Action は、事実をまたいで `blocking` を
  合わせる）。そのため、そうした要件のどの `next --for <要件>` にも出て、`check` は `blocked_on_human` になる
  （PR #26 のレビューの C1 と、その後のレビュー）。`done_when` は、
  成り立ちうる結果で書く。判断 21 の落とし穴のとおり、「文字通りに書く」は、`__proto__` の鍵や形の誤りでは初めから
  真になりうるので使わない。
  - `d1_migrations_config_hidden`: `<位置>` は、オブジェクトの一覧で、どの項目も展開、計算された値、`__proto__` の
    鍵を持たず、バインディングの名前を空でない文字列で書く（`binding: ""` も読めないため）。
  - `d1_migrations_pattern`: `<位置>` の項目は `migrations_pattern` を書かず、`migrations_dir` でディレクトリを示す。
  - `d1_migrations_path_unread`: `<位置>` の `migrations_dir` は空でなく、ホームのパスを含まない。
  - `d1_migrations_dir_missing`: `<位置>` が示すディレクトリが、リポジトリにある（作るか、マイグレーションのある
    ディレクトリを指す）。
  - `d1_migrations_dir_partial`: `<位置>` のバインディングのマイグレーションのディレクトリを、走査が全部読み、
    その中の何も読まなかったものとして挙げない。括弧の中は、よくある止まり方を挙げるだけ（リポジトリの中にあって
    読め、シンボリックリンクが無く、ファイルの名前に空白、`#`、引用符、逆引用符が無く、`.sql` は 500 以下で、どれも
    1 MB 以下）。条件を並べるだけでは、走査が鍵にできない名前のファイルがあるとき、初めから真になるため。
  - `d1_migrations_dirs_differ`: `<位置の一覧>` が同じディレクトリを示す。
- 走査の穴: 走査が、自分の位置（理由は `other`）で範囲に載せ、穴の判定は、理由が `other` のその位置だけを見る。
  設定の読み取りが同じ文字列でほかの理由で載せるもの（`d1_databases[0]` という名前の知らない鍵、ホームのパスの
  ために外した D1 の項目）は、穴にしない。これで、読まなかったマイグレーションの代わりに、登録したテストが `pass`
  を立てることは無い（`attest` も断る）。
  - `config_hidden` の環境ごとに `d1_databases`（名前付きの環境は `environments[i].d1_databases`）。設定の読み取りの
    ラベル（`env.<名前>.d1_databases`）は環境の名前を含むので、その末尾で推し量らない。推し量ると、
    `metadata.d1_databases` のような鍵まで穴にしていた（レビューの C4）。
  - 一部しか読めなかったディレクトリと、書いた `migrations_dir` の無いディレクトリは、それを読む項目ごとに、
    `…migrations_dir`（既定のディレクトリなら項目）。穴の判定は、読んだファイルの名前に結べる診断を穴から外すので、
    診断だけでは穴が消えうる: 読んだファイルの名前で始まり `#` を含む名前、ソースのファイルを指す `migrations_dir`、
    ソースのファイルの名前に `#` を続けた無いディレクトリ（レビューの C2、C3 と、その後のレビュー）。既定の
    ディレクトリが無いときは、空と分かったものなので穴にしない。
  - `pattern`、`path_unread` は、もとから穴。
  - `dirs_differ` は、どのディレクトリも全部読み、そのファイルを範囲とダイジェストに持つので、穴にしない。登録した
    テストが通れば、ほかと同じく `pass`（静的には `unknown`）。
- 穴を数える関数（`codeScanGaps`）は、証明を読むすべての規則が使う。`d1_databases` を読み切れない設定で、通った
  証明のある結果が変わるので、その版を上げる: `d1.check-then-act` 62、`kv.atomic-requirement` 30、
  `kv.flag-propagation` 55、`queues.batch-redelivery` 53、`queues.idempotency` 45。判断 20（PR #24）が `main` で
  一つずつ上げた番号（61、29、54、52、44）の、さらに次にする（結果が判断 20 のものと違うため）。
- この判断の外（issue #17 の残り）: 計算された Durable Object の名前、`queues.consumers` の展開、計算された `vars`。
  環境全体が読めない（`*`）ときと、展開が `env` を決めうるときの、名前の書かれていないバインディングの
  マイグレーションも、ここでは扱わない。

### 試験（先に書いた）

- 1〜5 と `""` のそれぞれで、要件を結んだ INSERT と UPDATE の check-then-act は、`fail` ではなく `unknown` になり、
  理由に合う Action が結果と `check` の封筒にあり、`check` は `complete` にならない。`main` では、`""` の INSERT
  （もとから `unknown` で、原因に合う Action は無かった）のほかは、どれも `fail` だった。5 は、シンボリックリンク、
  空白を含むファイルの名前、1 MB を超えるファイルで確かめる。
- 1 は、その環境に名前の書かれていないバインディング（ほかの環境で UNIQUE を読んだもの）でも `unknown`。
  `__proto__` の鍵、空のバインディングの名前、形の誤りでも同じ。
- 文が 500 文字以上でも `unknown`。
- 1、2、`""`、4、5 は走査の穴になり、通った証明があっても `pass` にならない。
- 対照: 既定のディレクトリが無いとき、書いたディレクトリに `.sql` が無いときは、空と分かったまま（印も Action も
  無い）。全部を読めたディレクトリの UNIQUE は、これまでどおり `unique_constraint` を付ける（規則は何も言わない）。
- 既存の試験のうち、読まなかったディレクトリについて `fail` か緩和を求めていた 3 件は、この判断の結果に直した:
  リポジトリの外の絶対パスの `migrations_dir`（`codex-r25`。`fail` から `dir_partial` の `unknown`）、無い
  `db\migrations`（`codex-r27`。`fail` から `dir_missing` の `unknown`）、`migrations_dir` を書いた booking-d1 で
  ディレクトリを消した `ON CONFLICT DO NOTHING`（`snapshot.test.ts`。残していた緩和を、`dir_missing` の
  `conflict_trigger_unknown` に。既定のディレクトリが無いときに緩和を残すことは、同じ試験で確かめ続ける）。
- PR #26 のレビューの後で（先に失敗するのを確かめた）: 要件が結ばれていれば Action はその要件を止め、
  `next --for` に出る（C1）。読んだファイルの名前で始まり `#` を含む名前のファイルがある既定のディレクトリと、
  Worker の `main` を指す `migrations_dir` も、項目の位置で走査の穴になり、通った証明があっても `pass` にならない
  （C2、C3）。`metadata.d1_databases` のように末尾だけが同じ鍵は穴にせず、名前に `.` と `d1_databases` を含む環境の
  読み切れない `d1_databases` は `environments[i].d1_databases` で穴になる（C4）。違うディレクトリの環境の一つが
  無いか一部しか読めないときは両方の Action を出し、どの環境も宣言しない D1 のバインディングは事実にならないので、
  何も読まなかったものとして印を付けない（U2。これらは書いた時から通る）。
- 2df5933 のレビューの後で（先に失敗するのを確かめた）: 単一の勝者を求める二つの要件が同じコードを結ぶとき、
  Action は両方を止め、
  どちらの `next --for` にも出る。`d1_databases[0]` という名前の知らない鍵は穴にしない。`src/index.ts#missing`
  という無い `migrations_dir` も項目の位置で穴になり、通った証明があっても `pass` にならない。空と分かった三つの
  対照は、穴も作らないことを確かめる。
