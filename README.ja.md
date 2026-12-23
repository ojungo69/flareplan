# <img src="plugin/assets/logo.svg" width="40" height="40" align="absmiddle" alt=""> FlarePlan

[English](README.md) · [日本語](README.ja.md) · [リリース](https://github.com/ojungo69/flareplan/releases) · [Apache 2.0](LICENSE)

[![CI](https://github.com/ojungo69/flareplan/actions/workflows/ci.yml/badge.svg)](https://github.com/ojungo69/flareplan/actions/workflows/ci.yml)

**コーディングエージェントに、Cloudflare についての判断の点検を月に 1 度申し出させ、無人の仕事は止まったら知らせが届くように
作らせます。**

エージェントは、聞けばよく調べてくれます。困るのは、誰も聞かない間に起きる 2 つのことです。

- Cloudflare の上限や料金や製品が変わり、夏に決めた理由がもう正しくない。
- 夜のバックアップやキューや同期が止まり、誰にも知らせが届かない。

FlarePlan は、プロジェクトの `AGENTS.md` に入れる 1 つの文章です。エージェントに、この 2 つを見張らせます。サーバーも
プログラムもアカウントも要りません。Cloudflare とは別の、独立したオープンソースのプロジェクトです。

## どう見えるか

文章に書いた日を過ぎた後で、いつもの作業を頼みます。

> **あなた:** ドイツ語の「Ausverkauft」を「Derzeit nicht vorrätig」に変えてください。
>
> **エージェント:** `src/i18n/ui.ts` を直しました。Cloudflare の判断の点検日（12 月 10 日）を過ぎています。点検しますか？
>
> **あなた:** お願いします。
>
> **エージェント:** 6 件の判断のうち 2 件は、理由がもう正しくありません。メールは 1 通 5 MiB までではなく、今は 25 MiB まで送れるので、
> 10 MB の報告書を添付できます。AI Search は日本語の質問文でも探せるようになりました。まだ何も変えていません。どちらを見直しますか？

架空のプロジェクトを使った試験の返事をもとに、組み立てたやり取りです。

## 入れ方

まず、使っているエージェントにプラグインを 1 回だけ入れます。中身は文章と、導入の手順です。

**Claude Code**

```sh
claude plugin install flareplan --marketplace 'https://github.com/ojungo69/flareplan.git#v1.0.0'
```

**Codex**

```sh
codex plugin marketplace add ojungo69/flareplan@v1.0.0 && codex plugin add flareplan@flareplan
```

**Grok Build**

```sh
grok plugin install 'ojungo69/flareplan@v1.0.0#plugin' --trust
```

**Antigravity CLI**

```sh
agy plugin install https://github.com/ojungo69/flareplan/tree/v1.0.0/plugin
```

**Oh My Pi (OMP)**

```sh
omp plugin marketplace add https://raw.githubusercontent.com/ojungo69/flareplan/v1.0.0/.omp-plugin/marketplace.json && omp plugin install flareplan@flareplan
```

次に、プロジェクトを開いて **「FlarePlan をこのプロジェクトに入れて」** と頼みます。エージェントは文章を足し、見つけた
Cloudflare の判断を 1 件ずつ短いメモにし、もう正しくない理由を知らせます。アプリは変えません。

その後は、`AGENTS.md` を読むエージェントなら、プラグインがなくてもこの文章を目にします。

## 入る文章

自分で `AGENTS.md` に貼ってもかまいません。日付は今日から 30 日後にします。Claude Code を使うなら、`CLAUDE.md` に
`@AGENTS.md` の 1 行を足してください（なければ作ります）。この行がないと、Claude Code は `AGENTS.md` を読まないことがあります。
公開リポジトリでは、`docs/decisions` のメモは誰でも読めます。メモには、計画や費用や弱い所が出ます。

```md
## Cloudflare（次の点検: YYYY-MM-DD）

今日がこの見出しの日を過ぎていたら、何を頼まれた時も、返事の最後に、点検を申し出る 1 文を付ける。1 つの会話で 1 回。点検で答えるのは 3 つ。docs/decisions に書かれた理由のうち、もう正しくないものはどれか。前の点検の後に Cloudflare が出したもので、このプロジェクトを安全に、簡単に、または安くするものは何か。人が見ていない所で動くもののうち、失敗や停止が誰にも届かないものはどれで、それぞれ最後に成功したのはいつか。点検で変えるのは docs/decisions とこの日付だけ。メモを直し、抜けている判断を理由と公式ページつきで 1 件 1 ファイル（Markdown）で短く足し、日付を 30 日後にする（断られた時も）。点検の中で判断やアプリを変えたくなったら、先に必ず聞く。

人が見ていない所で動く・たまるもの（定期実行、キュー、バックアップ、同期、見張り）は、失敗した時と、動かなかった時の両方が人に届いて初めて完成とする。そこまで作らない時は、返事でそう伝える。
```

## 測った結果

架空のプロジェクトでの試験です。Claude Code で、Opus 5.6 と Sonnet 5.6 を使いました。

| | FlarePlan なし | FlarePlan あり |
| --- | ---: | ---: |
| 別の作業の返事で、期限の過ぎた点検を申し出た | 48 回中 0 回 | **96 回中 95 回** |
| 無人の仕事を作る時、失敗と停止の両方が人に届くようにした | 20 件中 7 件 | **20 件中 18 件** |

点検の申し出での「なし」は、同じプロジェクトとメモで、文章に日付がない場合です。無人の仕事の課題は、文章を書く時にも使いました。
申し出と点検と導入の問題は、文章を書く時には使わず、取り分けておいたものです。文章は、試しながら短くしました。申し出は、同じ
申し出の文を持つ以前の 2 つの文章で、無人の仕事は上の文章で測りました。どの数字がどの文章のものかは、[測定の記録](docs/evidence.md)（英語）にあります。

点検では、どちらのモデルも、もう正しくない理由 24 件をすべて見つけました（1 つ前の文章で）。導入の時も、出典のない古い文書から
24 件をすべて見つけました。
聞きさえすれば、エージェントは FlarePlan がなくても見つけます。誰も聞かないから、FlarePlan があります。

普段の作業の費用は、文章があっても変わりませんでした。点検は 1 回 2 分ほどで、トークンの定価で Opus なら約 1.3 ドル、
Sonnet なら約 0.65 ドルです。無人の仕事を作る作業の費用は、約 1.5 倍になりました（Opus は 0.84 → 1.35 ドル、
Sonnet は 1.09 → 1.62 ドル）。

[測り方と、まだ分からないこと](docs/evidence.md)（英語）

## しないこと

- **製品は選びません。** Opus 5.6 と Sonnet 5.6 は、Cloudflare 公式のプラグインと文書検索だけで、一行の頼み方からでも十分よく
  選びます。選択を左右する事実（だれが使うか、量、速さなど）は、プロジェクトの README に一度書いておいてください。Codex は弱く、
  [先に調べるよう 1 文](docs/evidence.md#when-the-request-is-one-plain-line)を足すと良くなりました。以前の FlarePlan は、
  エージェントの選び方を上回れませんでした。
- **自分からは動きません。** 点検の申し出は、日付を過ぎた後に誰かがそのプロジェクトで作業した時に出ます。
- **動いている仕事を見張りません。** 知らせが人に届く作りをエージェントに求め、知らせのない仕事を点検で聞くだけです。
- **見落とされることがあります。** 言語モデルへの指示だからです。どれくらい効いたかは、上の数字のとおりです。
- **場違いな所で申し出ることがあります。** 日付を過ぎると、コミットメッセージやリリースノートのように、プログラムや別の
  エージェントが読む返事にも、試験では 18 回中 5 回、申し出が混ざりました。日付を過ぎたら早めに点検するか、そうした返事を確かめて
  ください。

## 0.10 から移る時

0.10.1 までは、製品を比べるサーバーを手元で動かしていました。1.0.0 では、サーバーと 3 つの道具、コマンド、製品の一覧をなくしました。
先に古い版を外してください。名前が同じなので、古い版が残っていると、Claude Code と Codex では新しい版を入れられません。

| エージェント | コマンド |
| --- | --- |
| Claude Code | `claude plugin uninstall flareplan@flareplan --keep-data && claude plugin marketplace remove flareplan --scope user` |
| Codex | `codex plugin remove flareplan@flareplan && codex plugin marketplace remove flareplan` |
| Grok Build | `grok plugin uninstall flareplan --keep-data` |
| Antigravity CLI | `agy plugin uninstall flareplan` |
| Oh My Pi (OMP) | `omp plugin uninstall flareplan@flareplan && omp plugin marketplace remove flareplan` |

古い版を使い続けてもかまいません。タグ `v0.10.1` を指定して入れたものは、タグと配布ファイルを残すので、これからも動きます
（[当時の設定ページ](https://github.com/ojungo69/flareplan/blob/v0.10.1/docs/mcp-clients.md)、英語）。既定のブランチから入れたものは、
3 つの道具がなくなります。

プロジェクトの `.flareplan/` に残る古い記録は、もう何も読みません。消す前に、中の判断をメモに引き継ぐよう、エージェントに
頼んでください。`~/.cache/flareplan` はダウンロードしたものだけです。`~/.flareplan` には、このパソコンのすべてのプロジェクトの設定と
記録があり、`--state-dir` で選んだ時は判断もあります（それも引き継いでください）。古い版を使うプロジェクトがなくなってから
消してください。詳しくは
[変更履歴](CHANGELOG.md)（英語）にあります。
