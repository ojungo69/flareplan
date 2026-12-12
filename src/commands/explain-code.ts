import { ERROR_CODES, type ErrorCode, exitCodeFor, didYouMean, FlareplanError } from "../core/errors.ts";
import { type Command, langOf, runCommand } from "./context.ts";

interface Text {
  meaning: string;
  fix: string;
}

// Tool-owned text only (spec §13.2). Record<ErrorCode, ...> makes a new code without an entry a type error.
const EXPLANATIONS: Record<ErrorCode, { en: Text; ja: Text }> = {
  E_BAD_ID: {
    en: { meaning: "A record ID does not match the ID grammar (REQ, SF, DEC, OBL, IMP, CAND, Q, ACT, SNAP or PKT, then lower-case words joined by hyphens, at most 80 characters).", fix: "Copy the ID from a previous flareplan output instead of typing it." },
    ja: { meaning: "記録の ID が ID の文法に合っていません（REQ・SF・DEC・OBL・IMP・CAND・Q・ACT・SNAP・PKT の後に、小文字の語をハイフンでつないだもの。80 文字まで）。", fix: "ID は手で打たず、前の flareplan の出力からコピーしてください。" },
  },
  E_BAD_KEY: {
    en: { meaning: "A key is not 1 to 7 lower-case words (letters and digits) joined by hyphens, or is longer than 60 characters.", fix: "Use a key such as booking-write-path." },
    ja: { meaning: "キーが、小文字の英数字の語を 1〜7 個ハイフンでつないだ形になっていないか、60 文字を超えています。", fix: "booking-write-path のような形のキーにしてください。" },
  },
  E_VALIDATION: {
    en: { meaning: "An input or a flag is invalid. The error names the path, what was expected and what was found; did_you_mean lists close matches.", fix: "Correct the value at the reported path and run the command again." },
    ja: { meaning: "入力かフラグが正しくありません。エラーに、場所、期待した値、見つかった値が出ます。did_you_mean に近い候補が出ることがあります。", fix: "示された場所の値を直して、もう一度実行してください。" },
  },
  E_REVISION_CONFLICT: {
    en: { meaning: "The record changed since you read it: expect_revision is not the current revision. Nothing was written (exit code 3).", fix: "Read the record again (explain DEC-...), merge your change into the current revision and send it with the new revision." },
    ja: { meaning: "読んだあとに記録が変わりました。expect_revision が現在の revision と違うため、何も書いていません（終了コード 3）。", fix: "記録を読み直し（explain DEC-...）、いまの revision に変更を合わせて、新しい revision を付けて送り直してください。" },
  },
  E_STATE_ROOT: {
    en: { meaning: "The state root is not <repo>/.flareplan or a directory under the FlarePlan home.", fix: "Remove --state-dir, or point it under the FlarePlan home. Run doctor to see what the state root resolves to." },
    ja: { meaning: "状態の保存場所が、<repo>/.flareplan でも FlarePlan のホームの下でもありません。", fix: "--state-dir を外すか、FlarePlan のホームの下を指してください。doctor で解決先を確かめられます。" },
  },
  E_SYMLINK: {
    en: { meaning: "A path inside the state root is a symbolic link or not a regular file or directory. FlarePlan never follows links there.", fix: "Run doctor to list them, then remove the link or replace it with a regular file." },
    ja: { meaning: "状態の保存場所の中に、シンボリックリンクか、普通のファイルでもディレクトリでもないものがあります。FlarePlan はそこでリンクをたどりません。", fix: "doctor で一覧を出し、リンクを消すか、普通のファイルに置き換えてください。" },
  },
  E_OUT_OF_ROOT: {
    en: { meaning: "A path points outside the state root or the repository, or contains .. segments.", fix: "Use a path inside the repository, for example .flareplan/inputs/proposals/<key>.json." },
    ja: { meaning: "パスが状態の保存場所やリポジトリの外を指しているか、.. を含んでいます。", fix: ".flareplan/inputs/proposals/<key>.json のように、リポジトリの中のパスを使ってください。" },
  },
  E_LOCKED: {
    en: { meaning: "Another FlarePlan process holds the lock, and it was not released in time (exit code 3). A lock naming a live PID stays in place regardless of age, even if the OS has reused the PID.", fix: "Check the PID and file named by the error. If no FlarePlan process with that PID is running and the file still contains the same lock, delete that file and retry. Otherwise wait and retry." },
    ja: { meaning: "ほかの FlarePlan のプロセスがロックを持っていて、時間内に解放されませんでした（終了コード 3）。記録された PID のプロセスが動作中なら、OS が PID を再利用した場合も、経過時間にかかわらずロックは残ります。", fix: "エラーに表示された PID とファイルを確認してください。その PID の FlarePlan が動いておらず、ファイルが同じロックのままなら、そのファイルを削除して再実行してください。それ以外は、解放を待って再実行してください。" },
  },
  E_NOT_WRITABLE: {
    en: { meaning: "FlarePlan cannot create its lock because the directory is not writable (a read-only checkout or file system, or no permission). It takes the lock even to verify, so reading commands stop too (exit code 2).", fix: "Run FlarePlan in a writable checkout, point --state-dir or FLAREPLAN_HOME at a writable directory, or have the directory's owner restore write permission, then retry." },
    ja: { meaning: "ディレクトリに書き込めない（読み取り専用のチェックアウトやファイルシステム、または権限が無い）ため、FlarePlan がロックを作れません。確かめるだけでもロックを取るので、読むだけのコマンドも止まります（終了コード 2）。", fix: "書き込めるチェックアウトで実行するか、--state-dir や FLAREPLAN_HOME を書き込める場所に向けるか、ディレクトリの持ち主に書き込みの権限を戻してもらってから、再実行してください。" },
  },
  E_NOT_FOUND: {
    en: { meaning: "A file or record that the command needs does not exist.", fix: "Check the name. Run init first if the state root is missing." },
    ja: { meaning: "コマンドが必要とするファイルか記録がありません。", fix: "名前を確かめてください。状態の保存場所が無いときは、先に init を実行してください。" },
  },
  E_DERIVED_FIELD: {
    en: { meaning: "An input you wrote contains a field FlarePlan computes itself (id, revision, parent_revision, updated_at, updated_by or digest).", fix: "Delete that field from the input file; FlarePlan fills it in." },
    ja: { meaning: "書いた入力に、FlarePlan が自分で計算する項目（id、revision、parent_revision、updated_at、updated_by、digest）が入っています。", fix: "入力ファイルからその項目を消してください。FlarePlan が入れます。" },
  },
  E_UNKNOWN_FACT: {
    en: { meaning: "An input cites a source fact (SF-...) that is neither in the packaged facts nor in the ledger.", fix: "Search with facts search, or add the page with sources add and cite the new fact." },
    ja: { meaning: "入力が引用した根拠（SF-...）が、同梱の事実にも台帳にもありません。", fix: "facts search で探すか、sources add でページを加えて、新しい事実を引用してください。" },
  },
  E_FETCH_DENIED: {
    en: { meaning: "FlarePlan refused to fetch a URL: only https pages on the allowed Cloudflare documentation hosts are fetched.", fix: "Use an official developer or Blog page, a raw.githubusercontent.com/cloudflare/ source, or an individual public page under www.cloudflare.com/products/." },
    ja: { meaning: "FlarePlan が URL の取得を断りました。取得するのは、許可した Cloudflare の文書のホストにある https のページだけです。", fix: "開発者ドキュメント、公式 Blog、raw.githubusercontent.com/cloudflare/ の資料、または www.cloudflare.com/products/ 配下の公式製品ページを指定してください。" },
  },
  E_FETCH_FAILED: {
    en: { meaning: "A page could not be fetched (network error, timeout, an error status or too large). The reason is a code, never the server's text.", fix: "Check the network and the URL, then run the command again." },
    ja: { meaning: "ページを取得できませんでした（通信の失敗、時間切れ、エラーの応答、大きすぎる）。理由はコードで示し、サーバーの文は出しません。", fix: "通信と URL を確かめて、もう一度実行してください。" },
  },
  E_QUOTE_NOT_FOUND: {
    en: { meaning: "The quote you gave is not in the fetched page, so no fact was recorded.", fix: "Copy a sentence from the page exactly (retry_with_quote) and run sources add again." },
    ja: { meaning: "示した引用が、取得したページの中にないため、事実を記録しませんでした。", fix: "ページの文をそのままコピーして（retry_with_quote）、sources add をやり直してください。" },
  },
  E_NOT_ALLOWED: {
    en: { meaning: "The operation is outside what FlarePlan allows: a cf command that is not on the read-only allowlist, a secret file such as .dev.vars, or an input from outside the repository.", fix: "Use an allowed operation. FlarePlan never reads secret files and never runs other cf commands." },
    ja: { meaning: "FlarePlan が許していない操作です。読み取り専用の許可リストにない cf のコマンド、.dev.vars のような秘密のファイル、リポジトリの外の入力などです。", fix: "許可された操作を使ってください。FlarePlan は秘密のファイルを読まず、ほかの cf のコマンドも実行しません。" },
  },
  E_NEEDS_TTY: {
    en: { meaning: "This operation needs a person at a terminal (decision review, obligation waive, suppress add, trust, facts resolve, confirming an account label), so it refuses to run without one. That stops an agent's shell as it is, but a pseudo-terminal (script, expect, tmux) passes the check: it deters, it does not guarantee that a person ran it.", fix: "Ask the user to run the printed command in their own terminal. An agent must never wrap it in a pseudo-terminal." },
    ja: { meaning: "この操作は、端末の前にいる人が必要です（decision review、obligation waive、suppress add、trust、facts resolve、アカウントのラベルの確認）。端末が無ければ実行を断ります。エージェントのシェルはそのままでは止まりますが、疑似端末（script、expect、tmux）を使えば通れます。抑止であって、人が実行したことの保証ではありません。", fix: "表示されたコマンドを、ユーザー自身の端末で実行してもらってください。エージェントは、疑似端末で包んで実行してはいけません。" },
  },
  E_REMOTE_BINDING: {
    en: { meaning: "attest refused to run a test because it could read or write real Cloudflare resources: a binding has remote: true, the test's arguments or the configured runner command contain --remote, or the obligation is level 2 or 3 (an integration test in a real environment, which can reach Cloudflare through cf, wrangler or fetch). The error lists them. got token_changed: the --allow-remote token does not match this run, because it was made for another obligation or because what it covers changed after the user allowed it (the Wrangler config, the registered test or its arguments, the runner command, the obligation's level, or what the test can reach). The Vitest config and local imports are covered too. A mistyped token can also cause this error. When its Action has no --allow-remote, attest finds nothing in the Wrangler config that the run reaches and that needs the OK. got not_shown_in_full: untrusted[] does not show that entry in full; read it in the config. got config_unresolved: the Wrangler config, Vitest settings or local test imports leave the run's reach unknown. got --remote: the test's arguments or the configured runner command contain --remote, but the config names no binding it would reach.", fix: "To run the test locally, remove --remote (or --remote=...) from whichever source supplies it: the registered test's arguments or the configured runner command. Then write remote: false on each listed binding whose remote is true or not written literally, in every environment of the config, not only the test's. These stay listed while the config has them: a Workers AI, Media Transformations or K2 binding, which Wrangler always runs remotely; a service binding, since FlarePlan cannot tell whether Wrangler makes it remote; and a key that FlarePlan's copy of Wrangler's config schema does not know (correct or remove it if it is misspelled or not needed). A run with any of them needs the user's OK, and so does every run of a level-2 or level-3 obligation. If touching the real resources is intended and the user agrees, change nothing and run the refusal's Action as it is: its --allow-remote token covers everything untrusted[] lists and, for a level-2 or level-3 obligation, the obligation; a change to the test's arguments or the runner command changes the token. A person may instead name each listed binding, each listed key by its full path, and, for a level-2 or level-3 obligation, its OBL ID. Replace an old suffix such as future with env.preview.future for that environment. A binding whose name has the token's form (sha256: and 64 hex digits) can be allowed only with the Action's token. Use that token for any binding name or key path that looks like a token or has more than one interpretation. Names are split on commas and trimmed, so a name with a comma or with spaces at either end can be allowed only with the token too, and names do not check the config again: they allow whatever the config names at run time. After token_changed, ask the user again with the new Action; when that Action has no --allow-remote, run it: attest finds nothing that needs the OK (it does not find a level-1 test that reaches a real resource without a binding). got config_unresolved: resolve the config first (answer the Action's question). Use one static Vitest config, a literal wrangler.configPath matching the project for a Workers pool, and unambiguous local imports without computed paths. A token comes only with a refusal that lists bindings, a key that FlarePlan's copy of Wrangler's config schema does not know, or a level-2 or level-3 obligation. got --remote: no token is issued, because the config names no binding it would reach; remove --remote as above." },
    ja: { meaning: "attest がテストの実行を断りました。テストが本物の Cloudflare のリソースを読み書きするおそれがあります（バインディングが remote: true、テストの引数か設定した実行器のコマンドに --remote がある、または証明義務がレベル 2 か 3（本物の環境での結合テストで、cf、wrangler、fetch から Cloudflare に届く））。該当するものはエラーに並べます。got が token_changed のときは、--allow-remote の印がこの実行に合いません。別の証明義務の印であるか、ユーザーが了承した後に、印がまとめたもの（Wrangler の設定、登録したテストとその引数、実行器のコマンド、証明義務のレベル、テストが触れうるもの）のどれかが変わったためです。Vitest の設定とテストのローカルの import 先も印の対象です。印の入力間違いでも起きます。その Action に --allow-remote が無いときは、テストが触れて了承の要るものを、attest は Wrangler の設定に見つけていません。got が not_shown_in_full のときは、untrusted[] がその項目を全部は見せていません。設定で読んでください。got が config_unresolved のときは、Wrangler や Vitest の設定、またはテストのローカルの import 先を確かめられず、テストが触れうるものが分かりません。got が --remote のときは、テストの引数か設定した実行器のコマンドに --remote がありますが、設定はそれが触れるバインディングを名指していません。", fix: "テストを手元で動かすなら、--remote（--remote=… も）を、与えている方（登録したテストの引数か、設定した実行器のコマンド）から外してください。そのうえで、並んだバインディングのうち、remote が true のものと、remote が文字どおりに書かれていないものに、remote: false を書いてください。テストの環境だけでなく、設定のすべての環境で直してください。次のものは、設定にある限り並び続けます。Workers AI、Media Transformations、K2 のバインディング（Wrangler はいつも本物を使います）、サービスバインディング（本物を使うかどうかを FlarePlan は見分けられません）、FlarePlan が持つ Wrangler の設定スキーマの写しが知らない鍵（つづりの誤りや要らない鍵なら、直すか外してください）。これらが並ぶ実行と、レベル 2・3 の証明義務のどの実行にも、ユーザーの了承が要ります。本物のリソースに触れるのが意図どおりで、ユーザーが了承したら、何も変えずに、断ったときの Action をそのまま実行してください。その --allow-remote の印は、untrusted[] に並ぶものすべてを許し、レベル 2 か 3 の証明義務ではその義務も許します。テストの引数か実行器のコマンドを変えると、印も変わります。人は代わりに、並んだバインディングの名前、並んだ鍵ならそのパス全体、レベル 2・3 の証明義務ではその OBL の ID を書いて渡せます。従来の future のような末尾だけの指定は、対象の環境に合わせて env.preview.future のように直してください。バインディング名か鍵のパスが印の形（sha256: と 64 桁の 16 進数）である場合や、同じパスが複数ある場合は、Action の印でしか許せません。名前はコンマで分けて前後の空白を除くので、コンマや前後の空白を含む名前も印でしか許せません。また、名前で許すと設定をもう一度確かめず、実行のときに設定が名指すものを何でも許します。token_changed のときは、新しい Action でユーザーにもう一度尋ねてください。その Action に --allow-remote が無いときは、了承の要るものを attest は見つけていないので、そのまま実行してください（バインディングを通さずに本物の資源に触れるレベル 1 のテストは、見つけられません）。got が config_unresolved のときは、まず設定を解決してください（Action の問いに答える）。Vitest の設定を静的に読める一つに絞り、Workers プールの wrangler.configPath にはプロジェクトと同じ設定ファイルを文字どおりに書き、ローカルの import 先を一意にしてください。印が出るのは、バインディング、FlarePlan が持つ Wrangler の設定スキーマの写しが知らない鍵、レベル 2・3 の証明義務を並べて断ったときだけです。got が --remote のときは、その実行が触れるバインディングを設定が名指していないので、印は出ません。上のとおり --remote を外してください。" },
  },
  E_INTERNAL: {
    en: { meaning: "FlarePlan failed in a way it did not expect (exit code 5). The message is empty on purpose: no third-party text is printed.", fix: "Run doctor, then run the command again. If it repeats, report it with the command and the FlarePlan version." },
    ja: { meaning: "FlarePlan が想定していない形で失敗しました（終了コード 5）。ほかのツールの文を出さないため、メッセージは空にしてあります。", fix: "doctor を実行して、もう一度試してください。続くときは、コマンドと FlarePlan の版を添えて報告してください。" },
  },
};

export { EXPLANATIONS };

/** flareplan explain-code E_...: what an error code means and how to fix it, in English and Japanese. */
export const explainCode: Command = (argv, ctx) =>
  runCommand(ctx, "explain-code", argv, {}, async ({ flags, positionals }) => {
    const [code, ...extra] = positionals;
    if (code === undefined || extra.length > 0) {
      throw new FlareplanError("E_VALIDATION", { path: "argv", expected: "flareplan explain-code E_...", got: positionals.join(" ") || "missing", allowed: [...ERROR_CODES] });
    }
    if (!(ERROR_CODES as readonly string[]).includes(code)) {
      throw new FlareplanError("E_VALIDATION", { path: "argv", expected: "an error code", got: code, allowed: [...ERROR_CODES], did_you_mean: didYouMean(code, ERROR_CODES) });
    }
    const known = code as ErrorCode;
    const { en, ja } = EXPLANATIONS[known];
    const lang = langOf(flags);
    const text = lang === "ja" ? ja : en;
    return {
      parts: {
        results: [{ code: known, exit_code: exitCodeFor(known), en, ja }],
        actions: [],
        errors: [],
        summary: `${known}: ${text.meaning}`,
      },
      render: () => `# ${known} (exit code ${exitCodeFor(known)})\n\n${text.meaning}\n\n${lang === "ja" ? "直し方" : "Fix"}: ${text.fix}`,
    };
  });
