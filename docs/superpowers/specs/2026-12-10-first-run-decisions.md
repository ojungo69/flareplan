# FlarePlan: 初めて使う人の流れで決めたこと（2026-12-10）

決めたのは Claude Code（主担当、`AGENTS.md` の「Design decisions」）。README のとおりに、まっさらな環境で入れて動かしたときに
壊れたところ、足りなかったところを直した PR（#5、もとは #4）で、コマンドの約束（終了コード、エラーの種類、出力の形）を変えた部分を
ここに記録する。

この記録は、実装の後に書いた。`AGENTS.md` は「先に書いてから実装する」と決めているが、守れなかった。PR の GitHub の Codex の
レビューが指摘し、マージの前に書いた。どの判断も、誠実さの決まりを弱めない。行番号は、`main` の `8877362` のもの。

---

## 判断 6: `flareplan`、`--help`、`-h`、`<command> --help` は使い方を出し、終了コード 0 にする

### いまの動き

- `flareplan`（引数なし）、`flareplan --help`、`flareplan -h` は、`E_VALIDATION`（「a command」が要る）で終了コード 2
  （`src/cli.ts:17-30`）。
- `flareplan check --help` は、知らない旗として `E_VALIDATION`、終了コード 2（`src/commands/context.ts:31-56`）。
- 使い方は README にしか無い。初めての人が最初に打つコマンドが、どれもエラーになる。

### 案

| 案 | 中身 | 利点 | 欠点 |
|---|---|---|---|
| A | いまのまま（使い方の誤り、終了コード 2） | 約束が変わらない | 初めての人が最初に打つコマンドが失敗する。使い方を CLI から知る方法が無い |
| B | 使い方を出し、終了コード 0。`--json` なら封筒（`command` は `help`、`state` は `complete`） | 多くの CLI と同じ。エージェントも `--json` で使い方を読める | 引数なしの `flareplan` の終了コードが 2 から 0 に変わる |
| C | 使い方を出すが、終了コード 2 のまま | 終了コードが変わらない | 頼まれて出した使い方を「失敗」と報告する。エージェントが誤りとして扱う |

### 決定: B

使い方を頼まれて出すのは、成功である。終了コードの約束は「0 は complete」なので、使い方を出し終えたら 0 が正しい。
ただし、`flareplan --json`（コマンドが無く、`--json` だけ）は、これまでどおり `E_VALIDATION`、終了コード 2 にする。
エージェントが JSON を求めてコマンドを書き忘れた場合は、黙って使い方を返すより、誤りとして知らせるほうがよい。
`flareplan --json --help` は使い方の封筒を返す。

### 仕様

- `help` コマンドを足す。`flareplan help` はコマンドの一覧、`flareplan help <command>` はそのコマンドの使い方を出す。
  知らない名前は `E_VALIDATION`（`did_you_mean` 付き）。
- 一覧は、コマンドの表（`src/commands/index.ts`）と同じ名前を持つ表（`src/commands/help.ts`）から作る。
  表に無いコマンドは型の誤りになる。使い方の行に書いた旗は、そのコマンドが受け付ける旗でなければならない（試験で確かめる）。
- `<command> --help` と `<command> -h` は、そのコマンドの使い方を出す（`help <command>` と同じ封筒、終了コード 0）。

### 試験

- `test/commands/help.test.ts`: 引数なし、`help`、`--help`、`-h` で一覧、`--json` で封筒、どのコマンドも `--help` と `-h`
  で使い方、知らない名前は `E_VALIDATION`。引数なしの `--json` は `E_VALIDATION` のまま（`test/cli/cli.test.ts`）。

---

## 判断 7: `--help` と `--json` は、コマンド自身の解析器と同じ読み方で見分ける

### いまの動き（判断 6 の最初の実装）

- `--help` は、コマンド名の後ろの引数のどこかにあれば使い方にしていた（`rest.includes("--help")`）。
  そのため、`req answer … --value -h`（値としての `-h`）や、`start -- --help`（`--` の後ろの文）でも使い方を出し、
  コマンドが動かなかった。
- `--json` は `argv.includes("--json")` で決めていた。`--` の後ろにあっても JSON になった。

### 案

| 案 | 中身 | 利点 | 欠点 |
|---|---|---|---|
| A | 生の引数を文字で調べる（いまのまま） | 簡単 | 値や `--` の後ろを旗と取り違える |
| B | コマンドの旗の型を使って `parseArgs` で読み、その字句（token）で決める | コマンドが受け取る読み方と一致する | 読む処理がもう 1 回増える |

### 決定: B

使い方を出すかどうかと出力の形は、コマンドがその行をどう読むかと食い違ってはならない。

### 仕様

- `readCommandLine(argv, own)`（`src/commands/context.ts`）が、コマンドの旗の型で 1 回読む。
  - `help`: `--help` か `-h` が、それだけで 1 つの引数として、`--` より前にあるとき。文字列の旗の値（`--value -h`）、
    短い旗の束（`-xh`、`--changed` の打ち間違いの `-changed`）は使い方にしない。
  - `json`: `--json` が旗としてあるとき。または、文字列の旗が値として取ってしまったとき（`--repo --json`）。
    後者は値の抜けという使い方の誤りになるが、頼まれた形（JSON）で知らせる。`--` より後ろの `--json` は文字。
- 知っているコマンドには、`src/cli.ts` は行を読まずに渡す。コマンドは `runCommand` の中で、自分の旗の型で読む。
  知らないコマンドと引数なしのときだけ、全体の旗（`--json` など）で読む。

### 試験（先に書いた）

- `test/commands/help.test.ts`: 値としての `-h` と `--help`、`--` の後ろ、短い旗の束は使い方にならない。
  6 つの行で、出力が JSON かどうか。値の抜けた誤りが JSON で出ること。

---

## 判断 8: 解析器が読めないコマンド行は、使い方の誤り（`E_VALIDATION`、終了コード 2）にする

### いまの動き

- `parseArgs` は、`-` で始まる引数を短い旗の束として 1 文字ずつ展開する。巨大な引数（約 13 万文字）や、巨大な数の引数で、
  スタックがあふれる（`RangeError`）。
- そのとき `parseFlags` の例外は `runCommand` の中で `E_INTERNAL`（終了コード 5、「internal error」）になっていた。

### 案

| 案 | 中身 | 利点 | 欠点 |
|---|---|---|---|
| A | いまのまま（内部の誤り、終了コード 5） | 変更が無い | 利用者の入力の誤りを、FlarePlan の不具合として報告する |
| B | 使い方の誤り（`E_VALIDATION`、`path: "argv"`、終了コード 2） | 入力の誤りとして正しく知らせる | エラーの種類が変わる |

### 決定: B

終了コード 5 は「FlarePlan の内部の誤り」と約束している。読めない行は入力の側の問題なので、2 が正しい。

### 仕様

- `tokensOf`（`src/commands/context.ts`）が `parseArgs` を呼び、`RangeError` だけを受け止めて `null` を返す。
  ほかの例外は、これまでどおり内部の誤り。
- `parseFlags` は `null` を受けたら `E_VALIDATION`（`expected` は「fewer or shorter arguments」）を投げる。
- 読めない行では、旗と値の区別がつかないので、`--json` がどこかにあれば JSON で知らせる（`--` の後ろでも）。
- 例外: コマンドの名前の位置にある `--help`、`-h`（と `--json --help`）は、解析器を使う前に読む。そのため
  `flareplan --help <読めない引数>` は使い方を出して終了コード 0、`flareplan <command> --help <読めない引数>` は
  `E_VALIDATION`、終了コード 2 になる。

### 試験（先に書いた）

- `test/commands/help.test.ts`: 巨大な引数の 3 つの行が、封筒と `E_VALIDATION`、終了コード 2 になる。
  文字列の旗の値としての巨大な引数は、そのコマンドの通常の結果になる。

---

## 判断 9: 証明のテストの雛形に、登録の方法と、テストに合うレベルを書く

約束（封筒、終了コード）は変えないが、エージェントの動きと人の了承に関わるので記録する。

### いまの動き

- `next --for REQ` の雛形の見出しは「Replace every TODO, then register this file as the test of an obligation」だけで、
  登録の方法（提案の `obligations` に書き、`decision.existing` と `decision.expect_revision` を付けて `review` し直す）が
  どこにも書かれていなかった。README の手順も `next` から `attest` に飛んでいた。

### 決定

- 雛形の見出しに、登録の例（`key`、`level`、`statement`、`test.runner`、`test.file`、`negative_control`）と、判断の更新、
  `review` のし直しを書く。
- `level` は雛形の種類で決める。`propagation-measure` は本物のサービスに触れるので 2（`attest` は
  `--allow-remote OBL-…` のときだけ走らせ、それには利用者のはっきりした了承が要る）。ほかの種類は手元で動くので 1。
  見出しに 1 とだけ書くと、本物のサービスに触れるテストが了承なしに走りうる。
- README と Skill の手順で、意味のレビュー（`review --packet`）は、テストを登録する `review` の後にする
  （登録の `review` は新しい版を作り、前の版の判定を引き継がないため）。

### 試験（先に書いた）

- `test/rules/templates.test.ts`: 種類ごとのレベル。`test/protocol/next.test.ts`: 見出しに登録の欄と判断の更新がある。
- `test/readme-example.test.ts`: README の最初の手順を同じ順に動かし、README の封筒と実際の出力が一致する。
