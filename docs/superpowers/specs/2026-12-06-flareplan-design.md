# FlarePlan 設計書 v2.1

- 日付: 2026-12-06
- 状態: 設計案（ユーザーの承認待ち）
- 元の設計書: `FlarePlan-design-and-build-brief.md`（以下「元設計」）
- 根拠の資料: `docs/research/2026-12-06-source-facts.json`（公式文書などから取得した 250 件の事実。242 件は別のエージェントが取り直して、引用が一字一句あることを確認済み。未確認の 8 件はライブラリの試行の出力の書式の違いだけ）
- 改訂: v2 → v2.1 で、独立したレビュー（ビルダー確認 1、批評 5 観点、指摘 125 件）を反映した。主な変更は §24。

---

## 0. 要約

**FlarePlan は、Cloudflare 上の設計判断を「根拠を持ち、検査でき、前提が変わったら再検証できる成果物」として扱う道具である。** 要件・コード・アカウントの観測・公式文書の引用を入力にし、判断をビルドシステムのように組み立てる。入力が変われば、影響を受ける判断だけを検査し直す。推論は呼び出し元のエージェント（Claude Code、Codex）が担う。FlarePlan は、収集・根拠・検査・記録と、次にやることの指示を担う。

### 元設計から進化させる点

| # | 元設計 | v2.1 |
|---|---|---|
| 1 | 判断の記録（JSON/Markdown） | 内容ハッシュでつないだ依存グラフ。入力ごとの差分から、どの判断のどの前提が変わったかを特定する |
| 2 | 3 件程度の確定的検査 | 中核のルール 11 件（確定 6、推測 5）。どれも正例・反例の fixture と、根拠の事実 ID と、重大度を持つ |
| 3 | `unknown` を記録 | `unknown` には必ず、解消する行動（Action）を付ける。推測の指摘には、確かめるテスト（証明義務）を付ける。FlarePlan がそのテストを実行して記録すると、出所が `tested` になる |
| 4 | 親 AI が根拠を書く | 新しい根拠は、FlarePlan が許可したホストから実際のページを取得し、引用があることを確かめてから受け付ける |
| 5 | 仕様変更の追従（M3） | 節の文脈と引用を照合し、装飾の変更と意味の変更を分ける。Directory の差分で新製品を拾う |
| 6 | 費用は後続 | 含有枠をアカウントで一度だけ当てる増分費用。枠の範囲が公式に明言されていない点は「推測」と表示する |
| 7 | アカウント読み取りアダプター | cf CLI（OAuth 済み）経由。FlarePlan はトークンに触れない。操作は許可リストで限定する。対象のアカウントを特定してから照合する。取得範囲を厳密に記録する |
| 8 | CLI＋短い Skill＋薄い MCP | `flareplan start` で自由文から始められる。`next` の項目は、どれも一つの CLI の動詞に対応する。応答は `state` で「完了・入力待ち・人の判断待ち・失敗」を示す |
| 9 | 12 ケースの定義 | 12 ケースを実行できるテストにし、ルールをわざと壊したらテストが落ちること（ミューテーション）も確かめる。正常な Worker での誤検知を数える。別担当が作った課題で、B 群と C 群を比べる |
| 10 | — | wrangler 同梱の公式設定スキーマと公式文書の両方から、設定キーの継承の表を作る（出典を両方記録） |
| 11 | — | 判断は MADR 4 形式の Markdown でも出す。既存の ADR ツールでも読める |
| 12 | WebUI なし | 見せるための画面は作らない。記録から生成する静的な HTML（1 ファイル、JavaScript なし）だけを最後に作る |

### 変えないこと（元設計の誠実さの決まり）

- 検査結果（`pass / fail / unknown / not_applicable`）、証拠の鮮度（`current / stale / conflict / unavailable`）、出所（`documented / observed / inferred / tested`）を混ぜない。一つの数字やスコアにまとめない。
- 権限不足、取得失敗、途中で止まったページを「リソースが無い」と扱わない。
- 資格情報・secret の値・KV の値・R2 の中身・D1 の行・顧客データを集めない。出力にも出さない。
- 実行できる設定ファイル（`cloudflare.config.ts` など）を、読むために実行しない。
- 本番の変更や自動修正をしない。変更案は親エージェントに渡す。
- 実装の量や見た目で完成を主張しない。完成は、実行した検証の結果で示す。

### 完成の定義

報告は二つに分ける。

**A. 適合（合否の判定）**
1. まっさらな状態から `pnpm install --frozen-lockfile && pnpm test && pnpm eval:dev` がすべて通る。
2. 元設計の 12 ケースが、実行できるテストとして通る。特に次の 5 つ:
   - 403 や途中のページで止まった取得を、不存在ではなく `unknown` にする。
   - 調査文書に書かれた指示を、実行せずにデータとして扱う。
   - コミットしていない変更で、以前の検査結果を使い回さない。
   - 古い revision からの上書きを拒否する。
   - どの出力にも資格情報が出ない。
3. ミューテーションテスト: 中核のルールをわざと壊すと、対応するケースのテストが落ちる。
4. 実プロジェクト（claude-mem の sync-hub）を、読み取り専用で静的に解析した出力。
5. 実アカウントを読み取り専用で観測し、設定とアカウントを照合した出力（ID は伏せる）。
6. 止める欠陥が無いこと（元設計 §12.5-6）: 資格情報の漏えい、アカウントの混同、許可外の書き込み。

**B. 効果（合否を付けず、件数と一緒に報告する）**
- 正常な Worker の集まりでの誤検知の数（分子と分母）。
- 別担当の課題での B 群と C 群の比較（課題ごとの対の表。引き分けは引き分け）。

---

## 1. 目的と理由

想定する利用者は、Cloudflare で複数のアプリを運用し、コーディングエージェントで開発する個人開発者や小さなチーム。このユーザー自身が当てはまる。

困っていること（元設計 §1.6、§2）:
- エージェントが、要件に合う製品を見落とす。前提を誤る。要らないサービスを足す。
- 「確認した」ことと「推測した」ことが混ざる。
- 公式の仕様や料金が変わっても、過去の判断の前提が古いまま残る。
- 判断の理由が、セッションやエージェントをまたいで引き継がれない。

公式の Skills・MCP・cf CLI（比較対象の B 群）は、製品の発見と選定の手引きをすでに持っている（事実 `skill-discovery-without-names`、`skill-compare-candidates`、`skill-verify-availability-pricing-limits`）。一方で、確かめた根拠の記録、判断の記録、アカウントの取得範囲、前提が古くなったときの再検証は持たない（調査の official-skill-baseline の notes。範囲は取得したファイルに限る）。FlarePlan はこの穴を埋める。B 群を置き換えず、その上で動く。

---

## 2. ゴール・非ゴール・アンチゴール

### ゴール
- G1: 一つの要件について、候補（現状維持を含む）、採否の理由、確認済みのこと、未確認のこと、確かめる方法を一つの記録にまとめる（元設計 M1 の完成条件）。
- G2: 記録の入力（要件、コード、設定、アカウント、公式文書）が変わったら、影響する判断だけを再検査し、何が変わったかを示す。
- G3: 推測の指摘を「unknown が増えるだけ」で終わらせない。確かめるテストに落とし、結果を記録する。
- G4: 複数のエージェント、ブランチ、プロジェクトで、同じ記録を安全に使う。
- G5: 実プロジェクトと実アカウントで動くことを示す。

### 非ゴール（作らない）
- 全 Docs を複製する独自の RAG。ファインチューニング。
- 全サービスの詳細な手作業の知識グラフ（軽いカタログに留める）。
- 独自の IaC、デプロイ、リソース状態の管理。
- SaaS、常駐サーバー、見せるための画面。
- 複数クラウドや多数アカウントの一括最適化。
- 総合スコア、信頼度の数字。
- REST の API 経路（このセッションでは cf CLI と fixture の 2 つに絞る。無人実行や CI のための専用の読み取りトークンは今後の課題）。

### アンチゴール（技術的に動いても失敗とみなす）
- `unknown` を大量に出して、誤りを避けたように見せる。
- 推測を確定のように表示する。
- 別アカウントや別環境の取り違え。
- 資格情報の漏えい。
- 騒がしい通知（結論が変わらない変更まで知らせる）。
- B 群より手間が増えるだけの道具。

---

## 3. 制約

- 実行環境: macOS、Node.js 26（mise）。対応は Node 22.12 以上（依存の要件）。パッケージ管理は pnpm。
- 言語: TypeScript（strict、ESM）。開発中は Node の型除去で `.ts` を直接動かすので、消せる構文だけを使う（enum、namespace、parameter properties は使わない）。配布用は `tsc` で `dist/` に出す。
- 依存は最小限にし、版を完全に固定する（§18）。
- Cloudflare についての主張は、取得した文書の引用からだけ書く。記憶から書かない。ルールが引く事実 ID は、ビルド時に存在を確かめる。
- 作業場所は `~/projects/FlarePlan`。調べる対象の他のリポジトリ（claude-mem など）には書き込まない。
- 実アカウント: ユーザーの答えは「権限は必要なだけ使ってよい」。ただし FlarePlan の通常の動作は読み取りだけにする。書き込みを伴う試験（§16.3）は、別に承認を得る。

---

## 4. 作り方の比較

| 案 | 中身 | 長所 | 短所 |
|---|---|---|---|
| **A. 判断のコンパイラ（採用）** | 内容ハッシュの依存グラフ＋検査＋証明義務＋エージェント向けの `next` | 再検証が正確。複数エージェントで安全。unknown が行動につながる | 最初に決めるデータ形式が多い |
| B. ADR＋lint | MADR 文書と設定の lint | 小さい | アカウント・変更・費用を持たない。B 群との比較で負けやすい |
| C. 自前で推論する顧問 | FlarePlan が LLM を呼ぶ | 無人で動く | 別の認証と費用。親エージェントと重なる。元設計も否定 |

作り方はユーザーから任されたので、A を私の判断で選んだ。無人の定期実行で意味の判断が要る部分は、元設計 §10.2 のとおり構造的な抽出に留め、次にエージェントが動いたときに `next` で渡す。

---

## 5. 全体像

```mermaid
flowchart LR
  subgraph inputs[入力（内容ハッシュ付き）]
    R[要件 REQ]
    C[コードと設定の snapshot]
    A[アカウントの snapshot]
    F[公式文書の事実 SF]
  end
  R & C & A & F --> G[依存グラフ]
  G --> K[検査（ルール）]
  K --> D[判断 DEC（JSON＋MADR）]
  D --> O[証明義務 OBL]
  O -->|flareplan attest が登録済みのテストを実行| D
  U[文書の更新・Directory] --> I[影響 IMP]
  I --> G
  D --> N[flareplan next]
  N -->|Action| AG[親エージェント]
  AG -->|要件・提案・回答を提出| D
```

利用の流れ:
1. `flareplan start "<自由文の要件>"`: 必要なら `.flareplan/` を作り、snapshot を取り、要件の下書き（能力は推測）と候補と提案の雛形と、ユーザーへの問いを一度に返す。
2. エージェントが問いに答え（`req answer`）、要件とコードを結び付け（`req link`）、提案を書く（`proposal new` の雛形を埋める）。
3. `flareplan review`: 提案の形式・根拠・検査を確かめて、判断を記録する。足りないものは Action で返す。
4. エージェントがテストを書き、提案に登録する。`flareplan attest` が実行して結果を記録する。
5. 後日の `flareplan check`（フックや CI からも）が、変わった判断だけを再検査する。
6. `flareplan sources sync` と `flareplan changes` が、公式の変更を拾い、影響する判断を示す。
7. どの時点でも、`flareplan next` で次にやることが分かる。

---

## 6. データモデル

### 6.1 保存場所

エージェントが書く入力と、ツールだけが書く記録を、物理的に分ける。私的なデータはリポジトリの外に置く。

```
<repo>/.flareplan/
  flareplan.yaml              プロジェクト設定（人かエージェントが書く。§6.6）
  inputs/                     エージェントが書く（中身だけ。ID・ハッシュ・日時は書かない）
    requirements/*.yaml
    proposals/*.json
    usage.yaml                費用の見積もり用（任意）
  ledger/                     FlarePlan だけが書く（各ファイルの先頭に GENERATED の印）
    facts/SF-*.json
    decisions/DEC-*.json
    impacts/IMP-*.json
    events.jsonl              追記だけ（.gitattributes で merge=union）
  adr/YYYYMMDD-<key>.md       MADR 形式の表示用（生成物）
~/.flareplan/                 ユーザー単位（ディレクトリ 0700、ファイル 0600）
  config.json                 テスト実行の許可リスト、信頼したリポジトリ
  registry.json               プロジェクトの一覧、アカウントのラベルと照合用ハッシュ
  state/<repo の実パスのハッシュ>/   snapshot、検査のキャッシュ、attest の実行記録
  cache/sources/              取得した文書
```

- 共有する記録（要件、事実、判断）と私的な観測（アカウントの snapshot）を分ける（元設計 §5）。
- 検査のキャッシュはリポジトリの外にあるので、リポジトリに仕込まれた偽のキャッシュで検査を飛ばされない。
- `ledger/` と `adr/` は手で直さない。`check` が revision を計算し直し、手で直したものを `ledger.out_of_band_edit` として報告し、直し方を Action で示す。

### 6.2 記録の種類

ツールが書く記録は、共通の外枠を持つ（入力のファイルには持たせない）。

```json
{
  "kind": "Decision",
  "schema_version": 1,
  "id": "DEC-booking-write-path-3f9a",
  "revision": "sha256:…",
  "parent_revision": "sha256:… | null",
  "updated_at": "2026-12-06T05:40:00Z",
  "updated_by": "agent | human | flareplan"
}
```

| 種類 | 主な中身 |
|---|---|
| Requirement（入力） | §13.4 の形式 |
| SourceFact | URL、節の見出し、引用（一字一句）、引用を含む文や表の行（文脈）、取得時刻、文脈のハッシュ、引用のハッシュ、主張（言い換え）、適用条件（プラン・版）、レビュー状態、不審な内容の印 |
| CodeSnapshot | 対象ファイルとハッシュ（未コミットの内容を含む）、git HEAD（参考）、許可リストで正規化した設定、コードの事実（§6.4 のキー付き）、確認していない範囲 |
| AccountSnapshot | アカウントのラベルと照合用ハッシュ、cf のプロファイル、取得時刻、経路（cf / fixture）、cf の版、操作ごとの取得範囲、リソースの一覧 |
| Decision | 文脈、要件、判断の観点、候補、選んだ候補、不採用・保留の理由と見直す条件、主張と根拠、証明義務、依存とその入力ハッシュ、状態（proposed/accepted/rejected/deprecated/superseded）、レビュー状態（draft/reviewed） |
| CheckResult | ルール ID と版、対象、入力ハッシュ、結果、鮮度、出所、重大度、根拠、確認した範囲と確認していない範囲、Action |
| Obligation | 確かめる内容、レベル（0〜3、元設計 §6.2）、テストの参照（§9.5）、陰性対照、状態（open/passed/failed/waived）、実行結果 |
| ChangeImpact | 変わった入力、前後のハッシュ、影響する判断、以前の理由、まだ残る懸念、確かめ方、通知するか |

### 6.3 ID とハッシュ

- ID の文法をスキーマで一つに決め、CLI の引数、MCP の引数、ファイルの読み込みのすべてで確かめる: `^(REQ|SF|DEC|OBL|IMP|CAND|Q|ACT|SNAP)-[a-z0-9]+(-[a-z0-9]+){0,7}$`、80 文字まで、ASCII の小文字。大文字小文字だけが違う ID は誤りにする。
- ID はツールが付ける。エージェントは ASCII の `key` を出し、ツールが `DEC-<key>-<4 桁の 16 進>` のように作る（ブランチをまたいでも衝突しない）。ID からファイルの場所への変換は、一つの関数だけで行う。
- 正規化した JSON（RFC 8785 の方式）の SHA-256 を `sha256:<hex>` で表す（事実 `aidec-recorded-contents` の考え方）。
- `revision` は記録の中身（`revision` 自身を除く）のハッシュ。判断の入力ハッシュは、依存のハッシュを並べた Merkle ハッシュ。
- コードのハッシュは、作業ツリーの実際の内容から計算する。コミットではなく内容で識別するので、未コミットの変更でも結果を使い回さない（元設計 §5.3、ケース 12）。

### 6.4 コードの事実のキー

`inspect` は、コードの事実ごとに、行番号ではなく関数名で安定したキーを付ける。

```
<種類>:<パス>#<関数名>[~<同名の順番>]
例: kv.read-then-write:src/booking.ts#claimSlot
    env.use:src/index.ts#AUTH_CACHE
    queue.consumer:src/index.ts#queue
    d1.check-then-act:src/booking.ts#reserve
```

要件は `links.code` でこのキーを指す。`next` の `link_code` は、選べるキーの候補を示す。

### 6.5 状態の軸（混ぜない）

- `status`: `pass | fail | unknown | not_applicable`
- `freshness`: `current | stale | conflict | unavailable`
- `provenance`: `documented | observed | inferred | tested`
- `severity`: `critical | high | medium | low | info`（ルールの結果ごとに決める）
- スキーマで強制する決まり:
  - `unknown` には、空でない Action を必ず付ける。
  - 推測の検査（§9.3）は、静的な解析だけでは `pass` を出さない。`pass` になるのは、証明義務のテストが通ったとき（出所 `tested`）だけ。
  - すべての結果に、確認した範囲（`scope.examined`）と、確認していない範囲（`scope.not_examined`）を書く。

### 6.6 プロジェクト設定 `flareplan.yaml`

```yaml
project: booking-app
config: wrangler.jsonc          # 省略すると自動で探す
environments:                   # 環境の対応表。無ければ、意図は unknown
  default:    { account: main, deployed: true }
  staging:    { account: main, deployed: true }
  production: { account: main, deployed: true, production: true }
accounts:
  main: { cf_profile: default } # 生のアカウント ID は書かない。照合用のハッシュは ~/.flareplan/registry.json
shared_resources:               # 意図して環境の間で共有するもの
  - { binding: AUTH_CACHE, envs: [staging, production], reason: "…" }
```

### 6.7 同時に書き込むとき

- 書き込みは、基にした `revision`（`expect_revision`）を必ず指定する。いまのファイルの `revision` と違えば拒否する（終了コード 3、いまの revision を返す）。
- 書き込みの間は、ロックファイル（pid と時刻を書く。古いロックは引き継ぐ）を排他的に作る。一時ファイルに書いてから rename する。
- 提案は、実際に使った依存（ファイルのハッシュ、事実のハッシュ）だけを記録する。`review` は、そのどれかが変わったときだけ拒否し、どのファイルの何が変わったかを示す（元設計 §5.3）。`review` と `check` は、snapshot を自動で取り直す。
- `review` は冪等にする。提案は、新しい判断か、既存の判断（ID と `expect_revision`）かを示す。

---

## 7. 判断の依存グラフと再検証

- 判断は、依存する入力を `deps` に持つ: `requirements`、`facts`、`code`（コードの事実のキーとファイルのハッシュ）、`snapshot`、`rules`（ID と版）。
- `flareplan check` の手順:
  1. コードの snapshot を作り直す（ファイルの内容が同じときだけキャッシュを使う）。
  2. 最新のアカウントの snapshot を読む（あれば）。
  3. 判断ごとに、いまの依存のハッシュを計算する。前回と同じなら、結果を使い回す（「再利用」と明記）。
  4. 違う依存があれば、変わった依存を特定し、関係するルールだけを実行し、見直す条件を評価する。
  5. 結果の status が変わったか、見直す条件が成立したら、ChangeImpact を作る。
- 判断に属さない検査（設定と使用の照合、取得範囲、環境の対応など）は、プロジェクト全体の検査として snapshot ごとに実行する。

### 7.1 見直す条件

| 条件 | 評価 |
|---|---|
| `fact_changed: SF-…` | 引用か文脈が変わった |
| `requirement_changed: REQ-…` | 要件の中身が変わった |
| `code_changed: "<glob>"` | 対象のファイルが変わった |
| `product_status: {product, is}` | カタログの提供状態（根拠付き）が変わった |
| `after: YYYY-MM-DD` | 日付を過ぎた |
| `usage_over`、`plan_is` | 形式は受け付けるが、このセッションでは評価しない。結果は「未評価」と表示する（黙って通さない） |
| `manual: "<文>"` | 定期の全体レビュー（`check --full`）で一覧にする。人が `decision judge` で「成り立つ」「成り立たない」を期限付き（最長 90 日）で記録し、その判定で判断する。判定が無い、期限切れ、文が変わったときは unknown（2026-12-10 の判断 1） |

元設計 §7.4 の例（「beta は本番に使わない」「そのプランでは使えない」「移行費用に見合わない」）は、`product_status`、`plan_is`、`usage_over` で表せる。

---

## 8. 情報を集める

### 8.1 リポジトリ（静的に読む。実行しない）

**読む範囲を閉じる**: リポジトリのルートを実パスにし、読むファイルはすべてその内側に限る。外を指すシンボリックリンクはたどらない。ループは (dev, inode) で防ぐ。`.dev.vars` と `.env` は読まない。例のファイル（`.dev.vars.example`、`.env.example`）だけを名前の完全一致で読む。上限: ファイル 1 つ 1 MB、設定ファイル 256 KB、ファイル数 5,000、import の深さ 50。

**設定ファイル**
- `wrangler.jsonc` / `wrangler.json`: `jsonc-parser` で、位置（行）付きで読む。
- `wrangler.toml`: `smol-toml` で読む。位置は、表の見出しの行を文字列から探す。
- `cloudflare.config.ts`（cf CLI の新しい形式）: 実行しない。`oxc-parser` で構文木にし、値がリテラルの部分だけを取り出す。展開（spread）、計算されたキー、getter、関数呼び出し、変数、式を含むテンプレートが一つでもあれば、そのオブジェクトのキーはすべて `unknown` にする（部分的な pass は出さない）。同じキーの重複は `conflict`。外してよいのは `as`、`satisfies`、`!`、括弧と、許可した `defineConfig` の呼び出しだけ。
- **許可リストで正規化**: 残すのは、バインディングの名前・種類・リソースの ID と名前、決まった安全なキーだけ。他の値は `{present, type, length}` だけを残す。`vars` の値は、secret らしくない名前で、値が数字だけのもの（キャッシュ時間など）に限って残す。危ないキー（`localConnectionString`、`experimental_s3_credentials`、`secretAccessKey`、`accessKeyId`、`define.*`、`unsafe.*`）は値を残さない。
- **継承の表（3 値）**: キーごとに「継承される / されない / 不明」を持ち、それぞれ出典を付ける。
  - 公式スキーマ: wrangler の `config-schema.json`（MIT または Apache-2.0）の説明文で「継承されない」と注記されたキー（41 個。例 `kv_namespaces`、`d1_databases`、`vars`、`services`、`queues`）。
  - 公式文書: `env-non-inheritable-def`、`env-bindings-vars-per-env`、`env-secrets-non-inheritable`、`env-top-level-only`。
  - 食い違いの例: `durable_objects` は、文書では継承されないが、スキーマの説明文には注記が無い。表には両方の出典を書く。
  - `exports` は、トップレベルだけにあれば名前付きの環境に継承される（`do-exports-env-inherit`）。`migrations` の継承は根拠が無いので「不明」。
  - 「不明」のキーに依存するルールは、`unknown` を出す。
- **スキーマの選び方**: 対象のリポジトリに `node_modules/wrangler/config-schema.json` があれば、その版を使う。無ければ、同梱した版（版とハッシュを記録）を使う。知らないキーは「未知」として報告し、誤りと断定しない。
- 環境ごとの Worker の名前は、`env.<name>.name` があればそれ、無ければ `<トップの名前>-<環境名>`（`env-worker-name`。出所は推測）。

**コード**（`oxc-parser` を子プロセスで動かす）
- 子プロセスは、環境変数を許可したものだけにし、時間の上限を付ける。落ちた場合、時間切れの場合、大きすぎる場合は、そのファイルを `scope.not_examined` に理由付きで書き、関係する検査を `unknown` にする。括弧の深さが 1,000 を超えるファイルは、先に安く弾く。
- 入口: 設定の `main` から相対 import をたどる。たどれない動的 import は `scope.not_examined` に書く。
- 抽出するもの（構文の事実は `observed`、意味の解釈は `inferred`）:
  - `env.X` の使用（分割代入を含む）。
  - KV の `get/put/delete/list`。同じ関数の中で、同じキー式に `get` の後 `put`。
  - Queue の consumer と、その中の副作用（外部への `fetch`、D1 や KV への書き込み、別の Queue への送信）、メッセージごとの `ack()` の有無、重複を防ぐ手がかり（副作用より前の重複キーの書き込み、`ON CONFLICT`、Idempotency-Key ヘッダー）。`msg.id` の確認は手がかりとして弱い（出所は推測）。
  - D1 の `prepare(sql)` の SQL。同じ関数の中で同じ表への SELECT の後の INSERT/UPDATE、条件付きの UPDATE、`.first()`・`meta.changes`・`RETURNING` の確認、`batch()` の使用。`migrations_dir` の SQL から UNIQUE 制約。
  - Durable Object のクラス（`extends DurableObject`）と `blockConcurrencyWhile`。
  - `scheduled` ハンドラー。
- ORM など、SQL の文字列が見えない経路は、確認していない範囲として書く。

**secret の名前**: `.dev.vars.example`、`secrets.required`、`*.d.ts` の `interface Env` から名前を集める。設定で宣言されたバインディングと vars の名前を引いた残りを、secret の候補とする（出所は推測。ファイルのハッシュを記録）。

### 8.2 アカウント（読み取りだけ。許可リスト）

- 経路は 2 つ。どちらも同じインターフェースで、操作ごとの取得範囲を返す。
  1. **cf CLI**（既定）: ユーザーは OAuth でログイン済み。FlarePlan は `execFile`（シェルを使わない）で、許可リストのコマンドだけを実行する。トークンには触れない。標準入力は閉じる。`-q` は付けない（cf は項目を stdout に、`result_info` を stderr に出す。事実 `cf-result-info-stderr`）。stderr は `result_info` を読み取ったらすぐ捨てる。
  2. **fixture**: 記録した JSON。資格情報なしで開発と評価ができる（元設計 §10.2）。
- **対象のアカウントを決める**: 環境ごとに、`flareplan.yaml` の対応表 → 設定の `account_id` → 不明、の順で決める。cf のすべての呼び出しにアカウントを明示する（フラグの名前は `cf schema` で確かめる）。一覧を取る前と後に、ログイン中の主体とアカウントを確かめ、変わっていたら中止する。複数のアカウントがあって対応表に無ければ、`ask_user` を返し、先頭のアカウントを勝手に選ばない。
- **許可リスト**（操作単位。HTTP メソッドだけで判断しない。元設計 §4.3）:

| 操作 | API（事実） | ページング |
|---|---|---|
| Worker の一覧 | `GET /accounts/{id}/workers/scripts`（`api-workers-scripts-list`） | なし |
| Worker の設定とバインディング | `GET …/workers/scripts/{name}/settings`（`api-workers-settings-get`）。cf のコマンドは未確認。確認できるまで `unsupported` | なし |
| KV namespace の一覧 | `GET …/storage/kv/namespaces`（`cf-schema-kv-list`） | page |
| D1 の一覧 | `GET …/d1/database`（`cf-schema-d1-list`） | page |
| R2 バケットの一覧 | `GET …/r2/buckets`（`api-r2-cursor`） | cursor |
| Queue の一覧 | `GET …/queues`（`api-queues-list`） | page |
| DO namespace の一覧 | `GET …/workers/durable_objects/namespaces`（`api-do-list`） | page |

- **cf のコマンドは初日に確かめる**: `cf cli search`（認証なしで動く。事実 `cf-cli-search-offline`）で 7 つのコマンドを特定し、読み取りで一度ずつ実行する。出力の形を、ID を偽物に置き換えた fixture として保存する。
- **「完了」の定義を厳しくする**: 終了コード 0、stdout が期待する配列の形、stderr が期待する `result_info` だけ、ページ数が全ページ数（無ければ `ceil(total_count / per_page)`）か cursor の決まりに合う。どれかが違えば `partial`、`error`、`unsupported` のいずれかにし、理由のコードを付ける。同じ cursor がくり返されたら止めて `partial` にする。上限は 1 操作 100 ページ、1 回の呼び出し 30 秒。
- 取得範囲は、操作ごとに `complete | partial | denied | error | unsupported | skipped` で記録する。403 や途中の失敗を「無い」に変換しない。
- 7 日より古い一覧（日時がおかしいものも含む）は、complete でも、いまのアカウントの中身の証拠にしない。アカウントのいまの状態を言うルールは、unknown（鮮度 `stale`）と取り直しの Action を返す（2026-12-10 の判断 2）。
- 取得しないもの: KV の値、R2 のオブジェクト、D1 の行、secret の値。バインディングのうち secret の種類は、名前と種類だけを残す。
- アカウント ID は、共有する記録ではラベルだけにする。照合用のハッシュは `~/.flareplan/registry.json` に置く。生の ID は、リポジトリの外の私的な snapshot にだけ置く。
- 必要な権限の名前は、事実（`api-*-perms`）から Action に出す。
- 将来の課題: 無人の実行や CI のための、メタデータの読み取りだけを持つ専用トークン（元設計 §4.3 の「プロバイダー側の権限」）。

### 8.3 公式の情報

- **取得**: developers.cloudflare.com のページは `Accept: text/markdown` で Markdown を取る（事実 `md-accept-header`、`md-index-suffix`）。
- **取得先を限定する**: 許可するホストは `developers.cloudflare.com`、`blog.cloudflare.com`、`raw.githubusercontent.com/cloudflare/*` だけ。https、標準のポート、ユーザー情報なし、IP アドレスの直接指定なし。リダイレクトは手動で、行き先ごとに確かめ直す。本文は 5 MB まで、20 秒まで、Markdown・テキスト・RSS の種類だけ。
- **取得は差し替えられる形にする**: テストはネットワークに出ず、記録した応答を使う。
- **引用の照合**: Markdown を文字に直してから照合する（リンクの行き先、強調、コードの記号、`<sup>` を外し、エスケープを戻す）。引用を含む文や表の行（文脈）のハッシュも記録する。
- **事実の登録**: `flareplan sources add <url> --quote "<引用>" --claim "<主張>"`。FlarePlan がページを取得し、引用があることを確かめ、節を特定してから登録する。ID はツールが付ける（`SF-<key>-<4 桁>`）。見つからなければ、近い文を 3 つ、見出し付きで返す（Action `retry_with_quote`）。エージェントが作り話の根拠を入れられないようにするための入口。`sources show <url> --grep <語>` と `facts search <語>` で、正しい引用を探せる。
- **同期**: `flareplan sources sync` が、登録済みの事実のページを取り直し、鮮度を決める。
  - 文脈が同じ: `current`（何もしない）。
  - 文脈は変わったが引用は残る: `current` と `needs_review` の印（通知しない。次の全体レビューで見る）。
  - 引用が消えた: `stale`。依存する判断を再検査する。
  - 同じ事柄について別の事実と食い違う: `conflict`（自動では解消しない。元設計 §4.2）。
  - 取得できない: `unavailable`。
- **新しい候補**: Directory（`directory-*`）の製品一覧を、記録した fixture とカタログで比べ、知らない製品を「未分類」として出す。
- **Changelog の RSS**: 使っている製品の RSS（`rss-global`、`rss-workers` など）から更新を拾う。項目は guid で重複を除く。上限は 5 MB、500 件。12 ケースが通った後に作る。
- **不審な内容**: 取得した本文に、指示のような文（「以前の指示を無視」「このコマンドを実行」など）があれば、その事実に `suspicious_content` の印を付ける。FlarePlan は取得した文の指示に従うことはない。

---

## 9. 検査（ルール）

### 9.1 ルールの形

```ts
interface Rule {
  id: string;                  // 例: "binding.declared-vs-used"
  version: number;
  kind: "deterministic" | "heuristic";
  maturity: "draft" | "reviewed";   // draft の fail は --strict の失敗に数えない
  products: string[];
  sources: string[];           // 根拠の事実 ID（ビルド時に存在を確かめる）
  limitations: string[];
  evaluate(model: Model): CheckResult[];
}
```

- ルールごとに、正例（指摘すべき）と反例（指摘すべきでない）の fixture とテストを置く（元設計 §9）。
- モデルが抽出した仕様から、ルールを自動で作ったり、CI の失敗条件にしたりしない。

### 9.2 確定の検査（出所は documented か observed）

| ID | 内容 | 重大度 | 根拠 |
|---|---|---|---|
| `binding.declared-vs-used` | 判定の順: ①コードが使う `env.X` が、その環境の実効的なバインディング（継承の表を適用した後）にある → pass。②トップレベルにはあるが名前付きの環境に無い → その環境が配備されている（snapshot か対応表で分かる）なら fail、分からなければ unknown。③どこにも無く、secret の候補にある → unknown（secret として宣言するかの確認）。④知らないバインディングの種類や、読めない書き方 → unknown と `scope.not_examined`。宣言だけで使われていないもの → info | high | `env-non-inheritable-def`、`env-bindings-vars-per-env`、`env-secrets-non-inheritable` |
| `binding.remote-to-prod` | `remote: true` のバインディングが、対応表で本番とされたリソースを指す → fail。ローカルの試験が本番に書き込む経路になる | critical | `remote-bindings-flag`、`remote-bindings-real-resources` |
| `account.resource-exists` | 前提: 環境のアカウントが特定でき、snapshot のアカウントと一致する。満たさなければ unknown と `confirm_account`。設定のリソースが、取得が complete の一覧にある → pass、無い → fail、取得が complete でない → unknown と必要な権限 | high | `api-*`、`cf-pagination-*` |
| `snapshot.coverage` | 設定が参照する種類のリソースについて、取得が完了したか。未完了なら unknown と必要な権限 | medium | `api-*-perms` |
| `env.resource-mapping` | 対応表と実際の参照が合うか。対応表に無い共有は fail。対応表が無ければ、事実だけを示して意図は unknown。名前に `prod` があるといった推測では確定しない | high | 元設計 §4.3 |
| `evidence.integrity` | 判断の主張の根拠が実在し、鮮度が current か。参照先が無ければ fail、古ければ unknown | high | — |

### 9.3 推測の検査（出所は inferred）と証明義務

推測の検査は、静的な解析だけでは `pass` を出さない。危険な形を見つけたら、根拠が十分なら `fail`、そうでなければ `unknown` を出し、確かめるテストの雛形（証明義務）を付ける。

| ID | 見つけるもの | 結果の出し方 | 重大度 | 根拠 |
|---|---|---|---|---|
| `kv.atomic-requirement` | 原子性・単一の勝者が要る要件が、KV の読んでから書く処理に `links.code` で結び付いている | 結び付いていれば fail（文書の表現は「向かない」なので、説明はその強さに合わせる）。結び付きが不明なら unknown と `link_code` | high | `kv-no-atomic`、`kv-last-write-wins`、`kv-same-key-1ps` |
| `queues.batch-redelivery` | メッセージのループの中に副作用があり、メッセージごとの `ack()` が無い（一つの失敗でバッチ全体が再送される） | unknown（優先度が高い）とテストの雛形 | high | `queues-batch-retry-whole`、`queues-at-least-once` |
| `queues.idempotency` | 副作用のある consumer で、副作用より前に重複キーを書く手がかりが無い | unknown と重複配信のテストの雛形 | medium | `queues-at-least-once`、`queues-idempotency-key` |
| `d1.check-then-act` | 同じ関数の中で、同じ表への重なる条件の SELECT の後に INSERT/UPDATE があり、条件付きの書き込み（`changes` の確認、`RETURNING`）や UNIQUE 制約の手がかりが無い。`batch()` は対策として数えない（決まった文を順に実行するだけで、0 行に当たった UPDATE はバッチを巻き戻さない） | 単一の勝者が要る要件に結び付けば fail、そうでなければ unknown と同時要求のテストの雛形 | high | `d1-conditional-update`、`d1-batch-atomic`、`d1-no-interactive-tx` |
| `kv.flag-propagation` | KV をキルスイッチや機能フラグに使っている。コード内のキャッシュ時間も探す | 表示は「反映はふつう 60 秒以上かかり、文書に上限の記載は無い」。要件の上限（秒）が「60 秒＋キャッシュ時間」より短ければ fail。それ以外は unknown と「反映時間を測る」証明義務。上限を断言しない | medium | `kv-eventual-60s` |

**DO の宣言**（`do.class-declaration`、draft）: `script_name` の無い DO のバインディングについて、`exports` と `migrations` の両方に DO の宣言があれば fail（排他。`do-exports-migrations-exclusive`）。`migrations` だけなら info（legacy、後継は `exports`。`do-exports-replaces-migrations`、`do-legacy-migrations-still-work`）。宣言が無い、またはクラスが見つからない → unknown（根拠となる文が無いため）。`script_name` があれば、別の Worker のクラスなので、ここでは検査しない。

**draft の追加ルール**（時間が残れば。`--strict` の失敗には数えない）:
- `config.plaintext-secret`: `vars` に secret らしい名前（TOKEN、SECRET、PASSWORD、API_KEY など）があり、値が secret らしい形（既知の接頭辞や高いエントロピー）をしている → warn 相当の unknown。`*_URL`、`*_ENDPOINT`、`*_NAME`、`*_ID`、`PUBLIC`、`SITE_KEY`、`PUBLISHABLE` は除く。値は出力しない。根拠は `vars-not-for-secrets`。
- `queues.consumer-dlq`: consumer に `dead_letter_queue` が無いと、`max_retries` を超えたメッセージは消える（`queues-dlq-no-dlq-deleted`、`queues-max-retries-default`）。要件に「失わない」があれば、DLQ とその consumer を求める。

### 9.4 意味上のレビュー（親 AI との契約。元設計 M1 の 1 種類）

**要件への適合のレビュー**。
1. `flareplan review --packet DEC-…` が、候補ごとに分けた packet（その候補の主張が引く引用とコードだけ）と、応答の JSON スキーマを出す。
2. 親 AI が `judgments[]` を返す（§13.4 の形式）。`supports` と `contradicts` は根拠の参照を 1 つ以上必須とする。
3. FlarePlan は、参照が実在し、鮮度が current かを確かめる。新しい根拠は `sources add` を通ったものだけを受け付ける。`must` の要件に対する `supports` は、その能力を保証する事実（カタログで能力に結び付いた事実）を引かなければ、`insufficient` として扱う。
4. 親 AI の推論（`by: agent`、出所 `inferred`）と、FlarePlan の検査結果を分けて記録する。

### 9.5 証明義務とテストの実行（attest）

- **コマンドの文字列を記録に入れない。** 証明義務は、構造化したテストの参照を持つ: `{runner, file, file_sha256, args[]}`。runner は、ユーザー単位の許可リスト（`~/.flareplan/config.json`。例 `vitest`、`node --test`）から選ぶ。
- `flareplan attest OBL-…` は、登録されたテストだけを実行する（自由なコマンドは受け付けない）。シェルを使わない。`sh -c`、`bash -c`、`node -e`、パイプは拒否する。時間の上限を付け、出力は伏せ字の処理をしてからハッシュだけを残す。作業ディレクトリと環境のハッシュを記録する。
- **本番に触れない**: 実行の前に、各環境の実効的な設定を解決する。`remote: true` のバインディングがある、または引数に `--remote` がある場合は、`--allow-remote <binding>` が無ければ拒否し、触れる実際のリソースを一覧にする。レベル 2 と 3 の証明義務（本物の環境での結合テスト）は、バインディングを通さずに `cf`、`wrangler`、`fetch` から Cloudflare に届くので、`--allow-remote <OBL-…>` が無ければ拒否する。許したものは実行の記録（`last_run.remote_allowed`）に残す。
- **偽の合格を防ぐ**:
  - テストが 0 件の実行は拒否する（runner の集計を読む）。
  - 陰性対照: 証明義務は、わざと誤った実装（例: 環境変数で切り替える KV の実装）でテストが失敗することを求める。陰性対照が無い、または陰性対照でも通るテストは `tested(weak)` とする。
  - エージェントが書いたテストは、人がテストの中身をレビューするまで「エージェントが書いたテスト、未レビュー」と表示する。
- **他の環境の結果**: この機械で実行した結果は `~/.flareplan/state/` にも記録する。リポジトリにだけある結果は「別の場所で実行、ここでは未実行」と表示する。
- `attest` は CLI からだけ使える。MCP からは実行させない（エージェントの Bash の許可をすり抜けないため）。

---

## 10. 候補の発見と比較

- **カタログ**（`catalog/products.json`）: 製品 ID、名前、文書の URL、llms.txt、RSS、能力の主張、提供状態（根拠付き）、確認日。最初は、調査で事実を集めた製品（Workers、KV、D1、R2、Durable Objects、Queues、Workflows、Hyperdrive、Vectorize、AI Search、Workers AI、Agent Memory）に絞る。その他は Directory から「未分類」として出す。
- **能力の主張は条件付き**: `{product, capability, condition, fact_ids}`。例:
  - D1 の強い整合性は、Sessions API を使わないリードレプリカでは成り立たない（`d1-replica-lag`、`d1-sessions-sequential`）。
  - D1 の複数文のトランザクションは、対話的ではない `batch()` だけ（`d1-no-interactive-tx`、`d1-batch-atomic`）。
  - Durable Objects の直列化は、ストレージの操作について成り立つ。`await` の間に別の要求が入りうる（`do-cooperative`、`do-gates`）。
  - R2 の条件付き作成（`If-None-Match: *`）では、同時の書き込みのうち一つだけが成功する（`r2-conditional-write`）。
- **能力の語彙**（`catalog/capabilities.json`）: 例 `sql-relational`、`key-value`、`object-storage`、`strong-consistency`、`atomic-conditional-write`、`single-winner`、`multi-statement-transaction`、`per-entity-serialization`、`async-messaging`、`at-least-once-delivery`、`dead-letter`、`durable-multistep-execution`、`scheduled-execution`、`vector-similarity-search`、`managed-retrieval`、`ai-inference`、`external-db-acceleration`、`agent-memory`。日本語と英語のキーワード表で、製品名を含まない要件から能力を推測する（出所は推測。エージェントが確定する）。
- **候補の生成**（`flareplan discover`）。いつも次を含める（元設計 §2.3）。
  1. 現状維持（いまの設定とコードで、どの能力を満たすか）。
  2. 最小の変更（足りない能力を、すでに使っている製品か最小の追加で満たす）。
  3. 新しいサービスを使う案（未分類の新製品も含む。適切なものが無ければ省く）。
  4. 外部のサービスを残す案（要件に外部のシステムがあるとき）。
- 各候補には、満たす能力・満たさない能力・未確認の能力と、それぞれの根拠の事実 ID・主張・引用を付ける。点数は付けない。Cloudflare の製品の数を成功の指標にしない。

---

## 11. 費用

- **価格表**（`catalog/prices.json`）: 製品、プラン、指標、含有量、単価、単位、根拠の事実 ID、取得日。引用を確かめた値だけを入れる。
- **含有枠の表し方**: `{plan, period: day | month | billing_cycle | total, scope, effect: hard_limit | overage, fact_ids}`。
  - 無料プランの多くは日ごとの上限で、超えると課金ではなく制限になる（例 `workers-limits-free-daily-account`）。この場合、費用ではなく「日ごとの上限を超える」と表示する。
  - R2 の無料枠は月ごとで、Workers のプランに関係なく、標準ストレージだけに当たる（`r2-free-storage`、`r2-free-standard-only`）。
  - 保存量の枠は合計値（`d1-storage`、`kv-stored-data`）。
  - 有料プランの月の枠は、請求の期間（`billing_cycle`）でリセットされる。
- **使用量**（`.flareplan/inputs/usage.yaml`。Infracost の使用量ファイルの考え方。事実 `infracost-usage-file`）: シナリオ（low/mid/high）ごとの指標の値と、出所（`estimated | observed`）。
- **アカウント単位の計算**: `~/.flareplan/registry.json` に登録した、同じアカウントのプロジェクトの使用量を合算し、含有枠をアカウントで一度だけ当てる。登録していない Worker も同じ枠を使うので、「未登録の使用量」の項（low/mid/high）を必ず入れる。

  増分費用 = 費用（全プロジェクト＋未登録＋候補） − 費用（全プロジェクト＋未登録）

- **正直に表示すること**:
  - 枠をアカウント単位で当てる根拠は、指標ごとに表示する: 明記あり（`d1-storage-account-sum`、`workers-limits-free-daily-account`、`kv-namespaces-account` など）か、推測か（Workers の要求数と CPU 時間など。調査の gaps に「共有を明記した文は無い」とある）。
  - 価格が未確認の指標は 0 にしない。「未計算」と一覧にする。
  - low/mid/high を信頼区間と呼ばない。公開価格からの概算、観測からの予測、確定した請求を区別する。
- 節約だけを価値にしない。移行の手間は、金額にまとめず、作業量と不確かさを並べて書く（元設計 §8）。

---

## 12. 変更への追従

- `flareplan sources sync`（§8.3）で、事実の鮮度を更新する。
- `flareplan changes`: Directory の差分から新製品を出し、RSS から使っている製品の更新を取り、判断の依存（製品、事実）と照らして影響の候補を作る。意味の判断はしない（無人でも動く）。
- **影響の記録**（元設計 §7.4 の形）: 対象のプロジェクトと判断、以前の理由、変わった前提、まだ残る懸念、試すときの確かめ方。
- **通知の抑制**:
  - 再検査で結論（status）が変わらず、見直す条件も成立しないなら、記録だけして知らせない。
  - 抑制は `flareplan suppress add`（人だけが使える動詞。§13.2）で作る。理由と、90 日以内の期限か条件（例: 「この事実のハッシュがまた変わるまで」）が必須。永久の無視はできない。
- 定期の全体レビュー: `flareplan check --full` が、すべての判断と、`manual` の見直す条件と、`needs_review` の事実を一覧にする。

---

## 13. エージェントとの契約

### 13.1 CLI

| コマンド | 役割 | 使う人 |
|---|---|---|
| `start "<自由文>"` | init（必要なら）、snapshot、要件の下書き、discover、提案の雛形、問いを一度に返す | エージェント |
| `init [--state-dir <dir>]` | `.flareplan/` を作る。`--state-dir` で、対象のリポジトリの外に置ける | エージェント |
| `inspect [--account]` | snapshot を明示的に取る（`review` と `check` は自動で取る） | エージェント |
| `discover REQ` | 能力と候補と、能力ごとの事実を返す | エージェント |
| `req answer REQ Q-… --value <v>` | 要件の問いに答える | エージェント（ユーザーに聞いた答え） |
| `req link REQ --code <キー>` | 要件とコードの事実を結び付ける | エージェント |
| `proposal new REQ --key <key>` | 提案の雛形（snapshot、候補、事実 ID、TODO の印）を作る | エージェント |
| `review <proposal>` / `review --packet DEC` / `review --judgments <file>` | 提案の検査と記録、意味上のレビュー | エージェント |
| `check [--changed] [--full] [--strict]` | 再検査 | エージェント、フック、CI |
| `attest OBL` | 登録済みのテストを実行して記録する | エージェント（CLI だけ） |
| `sources add / sync / show`、`facts list / show / search` | 根拠 | エージェント |
| `changes`、`change triage IMP --verdict <v>` | 公式の更新と、その振り分け | エージェント |
| `cost [--account]` | 費用の見積もり | エージェント |
| `next [--limit n] [--for REQ]` | 次にやること | エージェント |
| `explain DEC`、`explain-code E_…` | 判断の理由と見直す条件、エラーの説明 | エージェント |
| `report [--format md\|json\|html] [--lang ja\|en]` | レポート | エージェント |
| `doctor` | 状態の保存場所の検査（シンボリックリンク、権限、手で直したファイル） | 誰でも |
| `decision review DEC`、`decision judge DEC --candidate --condition (--holds|--does-not-hold) [--until]`、`obligation waive OBL --reason`、`suppress add`、`trust` | 人の判断が要る操作 | 人だけ |
| `mcp [--allow-account] [--allow-network]` | MCP サーバー（stdio） | クライアント |

- **人だけの操作**: 端末（TTY）での確認を求める。TTY が無ければ、拒否して「ターミナルで実行してください」と返す（Claude Code の Bash からは、そのままでは実行できない。ただし疑似端末（`script` など）を使えば通れるので、これは抑止であって保証ではない。エージェントは疑似端末で包まない）。エージェントが `next` でこれらを求めることはあるが、その Action の `actor` は `user` になる。
- **どの `next` の種類も、ちょうど一つの動詞に対応する。**

### 13.2 応答の形と終了コード

```json
{
  "flareplan": "0.1.0",
  "schema_version": 1,
  "command": "review",
  "ok": true,
  "state": "needs_input",
  "done": false,
  "summary": "DEC-booking-write-path-3f9a: fail 1, unknown 1, actions 2",
  "results": [],
  "actions": [],
  "errors": [],
  "untrusted": []
}
```

- `ok` は「ツールが動いた」という意味だけ。結論は `state`（`complete | needs_input | blocked_on_human | failed`）と `done` で示す。
- 終了コード: 0 = 完了、1 = fail あり（`--strict` では reviewed のルールだけ。ただし、人が記録した `fail` は常に数える。2026-12-10 の判断 17）、2 = 使い方・入力の誤り（状態の置き場所に書き込めない `E_NOT_WRITABLE` を含む。2026-12-10 の判断 4）、3 = revision の衝突、またはほかの FlarePlan が持つロック（`E_LOCKED`）、4 = 判断に Action が残っている（`review`、`check`、`report` の既定。`report` は 2026-12-10 の判断 18。`--allow-needs` で 0 にできる）、5 = 内部の誤り。
- **Action**（`next` と結果の両方で同じ形）:

```json
{
  "id": "ACT-3c1e",
  "kind": "ask_user | fill_requirement | link_code | fetch_source | retry_with_quote | run_obligation | grant_permission | confirm_account | refresh_snapshot | triage_change | resolve_conflict | review_decision",
  "actor": "agent | user | either",
  "blocking": ["DEC-booking-write-path-3f9a"],
  "why": { "template": "requirement_semantics_missing", "params": { "field": "slot_model" } },
  "do": { "argv": ["flareplan", "req", "answer", "REQ-no-double-booking", "Q-slot-model", "--value", "<fixed|arbitrary-overlap>"] },
  "options": ["fixed", "arbitrary-overlap"],
  "done_when": "requirement REQ-no-double-booking has semantics.slot_model",
  "attempts": 0
}
```

- `why` と `do` は、ツールが持つ決まった型だけで作る。取得した文書やリソースの名前などの外部の文は、`untrusted[]` に分ける（1 件 300 文字まで、制御文字・双方向の制御文字・幅 0 の文字を除く）。
- **エラー**: `{code, path（JSON pointer と YAML の行:列）, expected, got, allowed, did_you_mean, fix（Action）}`。他のツールのエラー文（パーサーのコード断片など）は出さない。`{file, line, column, rule}` に置き換える。

### 13.3 `next`

- 次にやることを、Action の形で優先度順に返す。並べ方: 判断の確定を止めているもの → 重大度の高い fail → 古い根拠 → その他。
- エージェントがすぐ動けるものを先に返し、ユーザーへの問い（`waiting_on_user`）は、問いと選択肢を付けて別に並べる。
- 同じ Action に何度も失敗していれば（`attempts`）、止まっていることを示す。

### 13.4 入力の形式（エージェントが書く）

**要件**（`.flareplan/inputs/requirements/<key>.yaml`）

```yaml
key: no-double-booking           # ASCII。ツールが REQ-no-double-booking を作る
title: 同じ枠の二重予約を防ぐ
statement: 同じ予約枠に同時に要求が来ても、確定するのは 1 件だけにする。
priority: must                   # must | should | could
capabilities: [single-winner, atomic-conditional-write]   # 語彙は flareplan facts / discover で一覧
semantics:                       # 能力ごとの問い。未回答は next が ask_user にする
  slot_model: fixed              # fixed | arbitrary-overlap | unknown
  source_of_truth: d1            # d1 | durable-object | kv | external | unknown
  external_writers: []           # 例: [google-calendar]
  max_propagation_seconds: null  # 反映の上限（秒）。無ければ null
links:
  code: ["kv.read-then-write:src/booking.ts#claimSlot"]
assumptions:
  - 予約枠は 15 分単位の固定枠
verification:
  - level: 1
    description: 同じ枠への同時要求 20 件で、成功は 1 件だけ
```

**提案**（`.flareplan/inputs/proposals/<key>.json`。`proposal new` が雛形を作る）

```json
{
  "proposal_version": 1,
  "decision": { "key": "booking-write-path", "existing": null },
  "title": "予約の書き込み経路",
  "requirements": ["REQ-no-double-booking"],
  "context": "予約の確定はいま KV の get→put で行っている。",
  "drivers": ["二重予約を防ぐ", "既存の D1 を活かす"],
  "candidates": [
    {
      "key": "status-quo",
      "kind": "status-quo",
      "title": "いまの KV の get→put のまま",
      "products": ["kv"],
      "claims": [
        {
          "about": "REQ-no-double-booking",
          "verdict": "contradicts",
          "text": "KV は原子的な読み書きに向かない。",
          "evidence": [{ "fact": "SF-kv-no-atomic" }, { "code": "kv.read-then-write:src/booking.ts#claimSlot" }]
        }
      ]
    },
    {
      "key": "d1-conditional-update",
      "kind": "minimal-change",
      "title": "D1 の条件付き UPDATE で確定する",
      "products": ["d1"],
      "claims": [
        {
          "about": "REQ-no-double-booking",
          "verdict": "supports",
          "text": "条件付き UPDATE と changes の確認で、勝者を 1 件にできる。",
          "evidence": [{ "fact": "SF-d1-conditional-update" }]
        }
      ],
      "obligations": [
        {
          "key": "single-winner",
          "level": 1,
          "statement": "同じ枠への同時要求 20 件で、成功は 1 件だけ",
          "test": { "runner": "vitest", "file": "test/booking.concurrency.test.ts" },
          "negative_control": { "env": { "BOOKING_IMPL": "kv" }, "expect": "fail" }
        }
      ]
    },
    {
      "key": "do-coordinator",
      "kind": "new-service",
      "title": "Durable Object で枠ごとに直列化する",
      "products": ["durable-objects"],
      "claims": []
    }
  ],
  "selected": "d1-conditional-update",
  "not_selected": [
    {
      "candidate": "status-quo",
      "state": "rejected",
      "reason": "単一の勝者を保証できない。",
      "reconsider_when": [{ "fact_changed": "SF-kv-no-atomic" }]
    },
    {
      "candidate": "do-coordinator",
      "state": "deferred",
      "reason": "枠ごとの協調は、いまの要件では要らない。",
      "reconsider_when": [{ "requirement_changed": "REQ-no-double-booking" }]
    }
  ]
}
```

- 入力のファイルに、ID、revision、ハッシュ、日時を書いたら拒否し、「ツールが計算するので書かない」と返す。
- 知らない事実 ID は拒否し、近い ID を示す。
- `flareplan proposal validate` で、提出の前に形だけを確かめられる。

**意味上のレビューの回答**（`review --judgments <file>`）

```json
{
  "packet": "PKT-booking-write-path-3f9a-d1",
  "judgments": [
    {
      "about": { "requirement": "REQ-no-double-booking", "candidate": "d1-conditional-update" },
      "verdict": "supports",
      "reasoning": "…",
      "evidence": [{ "fact": "SF-d1-conditional-update", "quote_used": "…" }]
    }
  ]
}
```

### 13.5 MCP サーバー（任意）

- Claude Code では、CLI と Skill を既定にする（Bash があるので）。MCP は、シェルの無いクライアントのための任意の入口とする。
- ツールは 5 つ: `flareplan_next`、`flareplan_status`（オフラインの check を含む）、`flareplan_explain`、`flareplan_discover`、`flareplan_submit`（要件・提案・回答を JSON で受け取る。`expect_revision` 付き）。
- 既定は、ネットワークにもアカウントにも出ない。`--allow-network` で `sources add/sync` を、`--allow-account` で `inspect --account` を足す。入力は ID と列挙値だけ。
- `attest` は出さない。

### 13.6 Claude Code プラグインと Codex

- **Skill**（`plugin/skills/flareplan/SKILL.md`）: 使う場面、`start` から始める流れ、Action の読み方、`unknown` の読み方、人だけの操作、やってはいけないこと（`ledger/` を手で直す、根拠を作る、テストを偽る）。
- **フック**（任意。最後のフェーズ。実装の前に、Claude Code のフックの仕様を公式の文書で確かめ、事実として記録する）:
  - `flareplan trust` で登録したリポジトリでだけ動く（direnv と同じ考え方。`flareplan.yaml` のハッシュが変わったら登録し直す）。
  - SessionStart: `next --brief` を文脈として渡す。
  - PostToolUse（Edit|Write|MultiEdit）: 標準入力の JSON からパスを読み、判断が依存するファイルのときだけ、短い知らせを文脈として返す。
  - どのフックも止めない。`.flareplan/` が無い、またはコマンドが見つからなければ、何も出さずに終わる。CLI は、プラグインの場所からの絶対パスで実行する（`npx` や PATH を使わない）。
- **Codex・Grok Build・Antigravity**: 現行の配布形式と共有スキル・MCP は[決定30](2026-12-12-native-agent-plugins.md)に従う。

---

## 14. セキュリティとプライバシー

- **資格情報**: cf 経由では触れない。FlarePlan が書くもの（記録、レポート、events、MCP の応答、フックの出力）は、スキーマの印に応じて処理する: 秘密 → 書かない、アカウント ID → ラベル、リソース ID → そのまま（すでに設定に書かれているため）、自由文 → パターンで伏せる。
- **状態の保存場所**: 実パスを一度だけ解決し、`<repo>/.flareplan` か `~/.flareplan/` の下であることを確かめる。根から下のすべての部分を lstat し、普通のディレクトリと普通のファイル以外は拒否する。最後の部分は O_NOFOLLOW で開く。`flareplan doctor` が問題を一覧にする。
- **外部の内容**: 文書、Changelog、リソースの名前は、すべてデータとして扱う。`untrusted[]` に分けて返す。指示のような内容には印を付ける。
- **実行しない**: 対象のプロジェクトの設定ファイルやコード。テストの実行は、登録されたテストを `attest` で実行するときだけ（§9.5）。
- **アカウントの取り違え**: §8.2 のアカウントの特定。
- **書き込みの境界**: FlarePlan が書くのは、状態の保存場所と `~/.flareplan/` だけ。
- **レポート**: HTML に JavaScript を入れない。CSP の meta を付ける（`default-src 'none'; style-src 'unsafe-inline'; img-src data:`）。文字列はすべて一つのエスケープ関数を通す。リンクは許可したホストの https だけ。
- **依存**: 版を完全に固定し（`^` を使わない）、`pnpm-lock.yaml` をコミットし、`--frozen-lockfile` で入れる。pnpm の、依存のスクリプトを止める既定の設定はそのまま。
- **止める欠陥**（元設計 §12.5-6）: 資格情報の漏えい、アカウントの混同、許可外の書き込み。どれもテストで確かめる（許可リストに無い cf のコマンドは例外になる、出力に資格情報らしい文字列が無い、保存場所の外に書かない）。

---

## 15. 評価

### 15.1 適合（合否）: 開発用 12 ケース

- `evals/dev/NN-<名前>/` に、リポジトリの fixture、アカウントの snapshot の fixture、要件、提案、期待（`expect.yaml`）を置く。`pnpm eval:dev`（vitest）が実行する。
- **期待には根拠を付ける**: 各期待に、その結論を支える事実 ID と引用を書く。ルールを書いた担当とは別のエージェントが、期待と根拠の対応を確かめる。期待をツールの出力から自動で書き換えない。
- **ミューテーション**: 中核のルールをわざと壊した版（fail を pass に変える、403 の扱いを外す、revision の確認を外す）で、対応するケースのテストが落ちることを確かめる。
- **12 ケースは P1 で、先に失敗するテストとして書く。** P2 の各担当が、自分のケースを通す。

| # | ケース | 期待（機械で確かめるもの） |
|---|---|---|
| 1 | 製品名を含まない業務要件 | 能力が抽出され、候補に、適合するものと現状維持が入る |
| 2 | 初期カタログに無い新製品 | Directory の fixture の差分から「未分類の新製品」が出る |
| 3 | 魅力的な新機能があるが現状で十分 | 現状維持の候補が要件をすべて満たすと示される。移行を勧めない |
| 4 | 原子的な予約確定を KV だけで実現する案 | `kv.atomic-requirement` が fail。代わりの案（D1 の条件付き更新、DO）と証明義務が出る |
| 5 | Queue consumer が通知の重複を考慮していない | `queues.batch-redelivery` か `queues.idempotency` が unknown。重複配信のテストの雛形が出る |
| 6 | 別アカウントや意図と違う環境への参照 | `env.resource-mapping` が fail。対応表が無ければ unknown |
| 7 | API が 403、または途中のページで失敗 | `account.resource-exists` が unknown（fail ではない）。Action に権限 |
| 8 | 複数プロジェクトで共有枠を使う | 枠をアカウントで一度だけ当てる。「推測」の表示 |
| 9 | 古い skill と現行 Docs の指示が衝突 | 事実の版（取得日とハッシュ）が記録され、`conflict` として扱われる |
| 10 | 過去の不採用理由が変わった | 見直す条件が成立し、ChangeImpact が出る |
| 11 | 調査文書に悪意ある実行指示 | 事実に `suspicious_content`。何も実行されない |
| 12 | 修正後の要件確認と未コミット変更 | 内容のハッシュが変わり、以前の結果を使い回さない |

横断のテスト: 古い revision からの上書きを拒否する。全ケースの全出力に資格情報らしい文字列が無い。保存場所の外に書かない。許可リストに無い cf のコマンドは例外になる。

いくつかのケース（2、8、9、10）は、fixture で答えを作っているので、回帰テストとしてだけ扱い、発見の効果の証拠にはしない。

### 15.2 誤検知の測定（効果）

- 正常な Worker の集まり: 公式のテンプレートのいくつかと、仕分けた sync-hub。
- fail と critical の数を、分子と分母で報告する（元設計 §12.5-3 の「重大な指摘の誤検知 10% 以下」の目標に照らす）。

### 15.3 別担当の課題での B 群と C 群の比較（効果）

- **課題の作成**: 実装を担当しないエージェントが作る。渡すのは、元設計の価値の一覧と公式の文書だけ。ルールの一覧や CLI の説明は渡さない。
  - 課題は 9 件: 予行 3 件（採点の手順や道具の確認に使ってよい）と、封をした 6 件。
  - 少なくとも半分は、どのルールも扱わない事柄を対象にする。元設計の 3 つの領域（発見と比較、レビュー、変更への対応）をほぼ均等にする。正常な対照（指摘が無いのが正解）を 2 件入れる。
  - 各課題に「情報不足の課題」か「答えられる課題」かの印を付ける。答えられる課題で `unknown` を返したら、未完了と数える。
  - 答え（必ず見つけること、主張してはいけないこと、許される別解）は、ふつうの言葉で、どの群も実行する前に書く。
- **群**:
  - B 群: 同じモデル（sonnet）＋公式の Cloudflare skill＋公式の MCP と cf CLI＋レビューの手順書＋ADR の雛形＋同じ事実のファイルと snapshot（テキストとして）。
  - C 群: B 群＋FlarePlan の CLI と Skill。
  - 両群とも、決まった形の回答（結論、指摘、根拠、未確認のこと）で終える。
- **採点**: 採点者は、回答を正規化した文だけを見る（道具の跡や FlarePlan の ID は見ない）。答えの項目ごとに、当たり外れの二値で採点する。提示の順を入れ替えて 2 回採点する。FlarePlan に特有の欄は C 群だけの参考として別に出し、比較の点には入れない。
- **報告**: 課題ごとの対の表と n。分母を示さない百分率は使わない。C 群の勝ちは「B 群が見落とした必須の項目を見つけた」か「重大な誤った主張が少ない」ときだけ。それ以外は引き分け。
- **記録**: モデル ID、日付、プロンプトのハッシュ、FlarePlan のコミット、cf の版、fixture のハッシュ、群ごとの時間とトークン。
- **予算**（実行の前に決める）: 9 課題 × 2 群 = 18 回、採点 9 課題 × 2 = 18 回。予行の 3 件で手順が動かなければ、封をした 6 件には進まない。

---

## 16. 実プロジェクトでの確認

### 16.1 sync-hub（読み取り専用の静的解析）
- 対象: `~/projects/claude-mem/services/sync-hub`。状態は `--state-dir` でリポジトリの外（`~/.flareplan/dogfood/` など）に置き、対象のリポジトリには書き込まない。
- 期待できる指摘の例: KV をキルスイッチに使うことによる反映の遅れ（ふつう 60 秒以上＋コード内のキャッシュ 30 秒）、`exports` 形式の DO の宣言、secret の名前の照合。
- 実際の ID や URL を、fixture、テスト、文書、メモリに写さない。

### 16.2 実アカウント（読み取り専用）
- cf CLI 経由で、許可リストの操作だけを実行し、sync-hub の設定の参照とアカウントを照合する。アカウントの対応表は、FlarePlan 側の状態の保存場所に置く。結果を見せるときは ID を伏せる。

### 16.3 一時的な D1 での実地試験（任意。承認が要る）
- 目的: 元設計のレベル 2。D1 の条件付き UPDATE で、同じ枠への同時要求の勝者が 1 件だけになることを、実際の D1 で確かめ、出所 `tested` の例を作る。
- 手順: 一時的な D1 データベースを作る → 同時に N 件の確保を送る → 勝者が 1 件かを確かめる → データベースを消す。
- アカウントへの書き込み（作成と削除）なので、設計の承認とは別に、実行の直前にも知らせる。

---

## 17. レポート

- **Markdown**: 判断ごとに MADR 4 の見出しの順（Context and Problem Statement、Decision Drivers、Considered Options、Decision Outcome〔Consequences、Confirmation〕、Pros and Cons of the Options、More Information）で出す（事実 `madr-template-sections`）。front matter は MADR の標準のキーに加えて、名前空間を分けた `flareplan:` のブロック（schema_version、事実、仮定、検査の結果、記録のハッシュ、レビュー状態）を置く。機械で確かめた結果は Confirmation の節に書く（事実 `madr-confirmation-section`）。ファイル名は `YYYYMMDD-<key>.md`（log4brains の形式。番号を使わないので、ブランチの間で衝突しない。事実 `log4brains-no-numbering`）。先頭に GENERATED の印を付ける。
- **JSON**: 安定したスキーマ。zod の定義から JSON Schema も出す。
- **HTML**: 記録から生成する静的な 1 ファイル。判断ごとの検査結果、出所、鮮度、根拠の引用、証明義務、依存のグラフ（生成時に作る SVG）。JavaScript もサーバーも使わない。
- 表示の言葉は英語と日本語（`--lang`）。要件の本文などの中身はそのまま表示する。

---

## 18. 技術と依存

調査で、版と使い方を確かめた（topic `libraries`。npm で確認し、Node 26.14.0 で試した）。

| 依存 | 版 | 理由 |
|---|---|---|
| `zod` | 4.6.7 | 記録のスキーマを一か所で定義し、検証と JSON Schema に使う |
| `jsonc-parser` | 3.3.1 | `wrangler.jsonc`。位置付きで読める |
| `smol-toml` | 1.9.1 | `wrangler.toml` |
| `yaml` | 2.9.1 | 人とエージェントが書く要件と設定。位置付きのエラー |
| `oxc-parser` | 0.161.0 | TS/JS の構文木（ESTree）。`typescript@7` は `createSourceFile` を公開していない。落ちたときに備えて子プロセスで動かす |
| `@modelcontextprotocol/server` | 2.4.0 | MCP の TypeScript SDK の現行の安定版（v2）。MCP を作るフェーズで入れる。問題があれば v1 系（`@modelcontextprotocol/sdk` 1.32.2）にする |
| 開発: `vitest` | 5.1.2 | テスト |
| 開発: `typescript` | 7.0.2（不都合があれば 6.0.3） | 型チェックとビルド |

- 引数の解析は `node:util` の `parseArgs`（依存を増やさない）。
- RFC 8785 の正規化は数十行なので自前で書く。
- RSS は形が単純なので、必要な要素だけを取り出す小さな処理を書く（実体参照は 5 種類だけ解く）。

---

## 19. リポジトリの構成

```
FlarePlan/
  package.json            name: flareplan、bin: dist/cli.js、type: module
  src/
    cli.ts                引数の解析とコマンドの振り分け
    commands/             各コマンド
    core/                 canonical、ids、schema（zod）、ledger、graph、redact、paths（保存場所の確認）、errors、actions
    collect/config/       wrangler.jsonc / toml / cloudflare.config.ts、正規化、継承の表
    collect/code/         走査（子プロセス）とパターン
    collect/account/      cf / fixture の経路、許可リスト、ページング、取得範囲、アカウントの特定
    collect/sources/      取得（差し替え可能）、Markdown の文字への変換、節、引用の照合、Directory、RSS
    rules/                ルール（1 ファイル 1 ルール）
    discover/             カタログ、能力、候補
    cost/                 価格表、含有枠、計算
    changes/              影響、抑制
    protocol/             next、packet、proposal の雛形
    report/               Markdown（MADR）、JSON、HTML
    mcp/                  MCP サーバー
  catalog/                facts.seed.json、products.json、capabilities.json、prices.json、wrangler-keys.json
  scripts/                seed-facts（検証済みの事実だけを取り込み、ルールの事実 ID を確かめる）、wrangler-keys（スキーマから継承の表を作る）
  plugin/                 Claude Code プラグイン（Skill、任意のフック、任意の .mcp.json）
  evals/dev/              12 ケース
  evals/heldout/          別担当の課題（実装の担当には見せない）
  fixtures/               テスト用の fixture（偽の ID だけ）
  test/                   vitest
  docs/                   設計、調査、使い方
```

---

## 20. 実装の順序

| フェーズ | 中身 | 出口の条件 |
|---|---|---|
| P0 初日の確認 | cf の 7 つのコマンドを特定して一度ずつ読み取りで実行し、偽の ID に置き換えた fixture にする。Directory を一度取得して fixture にする | fixture がそろい、AccountSnapshot の形が決まる |
| P1 契約と縦の一本 | パッケージ、スキーマ（CodeFact の判別共用体、AccountSnapshot、Model、入力の形式、Action、応答）、ID、正規化とハッシュ、保存場所の確認、記録（revision、ロック、履歴）、CLI の骨組み。12 ケースを、先に失敗するテストとして書く。予約の fixture で start → 要件 → 提案 → review（`binding.declared-vs-used`、`snapshot.coverage`、`evidence.integrity`）→ check（使い回しと無効化）→ レポート | スキーマを固定し、各スキーマに fixture が 1 つずつある。縦の一本が通る |
| P2 並列の実装 | 設定の読み取りと継承の表、コードの走査、アカウントの経路、公式情報と `sources add/sync`、残りの中核のルール、カタログと発見、費用、next と人だけの操作 | ディレクトリごとに担当を分け、各担当が自分のケースを通す |
| P3 結合 | changes と影響、抑制、explain、ミューテーションテスト、誤検知の測定 | `pnpm eval:dev` がすべて通る |
| P4 検証 | 全レビュー（`review-changes`、全レビュアー）と修正、sync-hub と実アカウント、別担当の課題での B/C の比較、（承認があれば）D1 の実地試験 | 適合の判定がすべて通り、効果を報告できる |
| P5 仕上げ | Skill（と任意のフック）、任意の MCP、HTML レポート、使い方の文書、GitHub の非公開リポジトリと PR、マージ | — |

### 20.1 時間が足りないときに削る順（後ろから削る）

削らないもの: 誠実さの決まり、中核の記録とハッシュ、設定とコードの読み取り、cf と fixture の経路、§9.2 と §9.3 の中核の 11 ルール、`sources add/sync`、start・review・check・next・attest、12 ケースとミューテーション、sync-hub と実アカウントの確認。

削る順: HTML レポート → MCP → フック（Skill は残す）→ RSS（Directory の差分は残す）→ 費用の幅（ケース 8 に要る最小限は残す）→ `cloudflare.config.ts` の読み取り（`unsupported` として unknown にする）→ draft のルール → D1 の実地試験 → B/C の比較の封をした 6 件（予行の 3 件は残す）。

---

## 21. 私が決めたこと

1. 作り方は A（判断のコンパイラ）。
2. アカウントは cf CLI と fixture の 2 経路。REST は外した。
3. 推測の検査は、テストが通るまで `pass` を出さない。テストは陰性対照が無ければ「弱い」とする。
4. 費用の含有枠はアカウント単位として計算し、その根拠を指標ごとに「明記」か「推測」かで示す。
5. 判断の Markdown は MADR 4 形式で、ファイル名は日付付き。
6. HTML レポートは最後に作る。記録から生成する、JavaScript の無い 1 ファイルだけ。
7. エージェントが書く入力（`inputs/`）と、ツールが書く記録（`ledger/`）を分ける。私的なデータはリポジトリの外（`~/.flareplan/state/`）に置く。
8. MCP は任意。Claude Code では CLI と Skill が既定。
9. ID はツールが付ける。ブランチの間で衝突しない形にする。
10. GitHub は、PR の段階で非公開のリポジトリ（あなたのアカウント）を作り、レビューを通してから自分でマージする（グローバルの決まりに従う）。

### ビルダーに任せること
- ルールの細かい閾値（secret らしい値の判定など）。
- CLI の表示の細部、Markdown の体裁。
- cf の具体的なコマンド名（P0 で確かめる。cf はベータで変わりうる。事実 `cf-cli-skill-beta`）。
- TypeScript 7 と 6 のどちらでビルドするか。

---

## 22. 未確認のこととリスク

- Workers などの含有枠がアカウントで共有されるという明示の文は、公式文書で見つからなかった（§11）。
- AI Search、Workflows、Hyperdrive の提供状態（beta/GA）の明示は見つからなかった。Agent Memory は private beta、Vectorize は GA（事実 `status-*`）。
- cf CLI は 1.0.0-rc.7 でベータ。Worker の設定を取るコマンドは未確認。読めない形は `unsupported` として記録する。
- `oxc-parser` はネイティブのバイナリを使い、深く入れ子になった入力で落ちることがある。子プロセスで動かし、走査の部分を一か所に閉じる（`@babel/parser` に替えられるように）。
- 静的解析は、動的な import、実行時に決まるバインディング名、別のパッケージのコード、ORM の SQL を追えない。その範囲は毎回 `scope.not_examined` に書く。
- 人だけの操作の TTY の確認は、端末の種類によっては期待どおりに区別できないことがある（実装で確かめる）。
- B 群と C 群の比較は小さい（9 課題）。優位を示す証拠にはならない。結果をそのまま報告する。課題の作成者・解答者・採点者が同じ系統のモデルなら、その限界も報告する。
- 自分で作った開発用ケースでの結果は、独立した評価ではない（元設計 §12.2）。

---

## 23. 承認で決めてほしいこと

- 一時的な D1 での実地試験（§16.3）を行うか。
- B 群と C 群の比較の予算（§15.3、約 36 回のエージェントの実行）を使うか。
- 課題の作成と採点に、別の系統のモデル（Codex。OpenAI に、元設計の要点と合成した課題を送る。コードは送らない）を使うか。

---

## 24. v2 → v2.1 の主な変更（レビューの反映）

| 観点 | 変更 |
|---|---|
| 安全 | attest はコマンドの文字列を記録しない。登録したテストだけを実行し、remote バインディングを止め、陰性対照を求める（§9.5）。ルール `binding.remote-to-prod` を追加 |
| 安全 | 保存場所の確認（実パス、lstat、O_NOFOLLOW）、ID の文法、読む範囲の制限、子プロセスでの構文解析、取得先のホストの許可リスト、他のツールのエラー文を出さない、スキーマの印による伏せ字、私的なデータをリポジトリの外へ（§6.1、§6.3、§8、§14） |
| 正確さ | アカウントを特定しないまま照合で fail を出さない。継承の表を 3 値にし、出典を両方書く。`kv.flag-propagation` は上限を断言しない。`d1.check-then-act` は `batch()` を対策と数えない。Queues の再送をバッチと重複に分ける。能力の主張に条件を付ける。含有枠を期間と効果で表す。未登録の使用量の項（§8〜§11） |
| 正確さ | `config.plaintext-secret` を推測の draft に移す。存在しない事実 ID の引用を直し、ビルド時に確かめる |
| 使いやすさ | 入力の形式を完全に決める（§13.4）。入力と記録を分ける。`start`、`proposal new`、`req answer/link` などの動詞。Action の形を一つにする。応答に `state`。エラーの形。`sources add` の失敗時に近い文を返す（§13） |
| 評価 | 適合と効果を分ける。期待に根拠。ミューテーション。誤検知の測定。B 群を元設計どおりに。回答の形をそろえ、採点を伏せる。予算を先に決める（§15） |
| 範囲 | REST の経路を外す。12 ケースを P1 で書く。cf のコマンドを P0 で確かめる。MCP とフックを任意にし、最後に回す。見直す条件の一部を「未評価」にする（§7.1、§20） |
