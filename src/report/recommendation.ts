import { printEnvelope } from "../core/output.ts";
import type { SourceWindow } from "../collect/sources/publications.ts";
import type { Envelope } from "../core/schema/actions.ts";
import type { compareRoles } from "../discover/role-comparisons.ts";

type Comparison = ReturnType<typeof compareRoles>;
interface Context {
  leads: string[];
  unrecognized: number;
  partial?: boolean;
  ja: boolean;
  sources: Pick<SourceWindow, "source" | "status" | "examined" | "date_range">[];
  indexes: string[];
  missing: number;
  unconfirmed: string[];
}

function publicationLines(context: Context) {
  const { ja, sources, indexes, missing } = context;
  if (!sources.length) return [];
  const lines = ["", ja ? "調査した発表 · 件数と範囲内の最新公開日（UTC）" : "Publication samples · entries examined and newest sampled date (UTC)"];
  for (const row of sources) {
    const date = row.date_range?.newest_day ?? (ja ? "日付不明" : "unknown");
    lines.push(`   ${row.source}  ${row.status}  ${row.examined}  ${date}`);
  }
  if (indexes.length) lines.push((ja ? "要確認の製品索引  " : "Check product indexes  ") + indexes.join(", "));
  if (missing) lines.push((ja ? "未確認の引用  " : "Unverified citations  ") + missing);
  return lines;
}

/** Render the ranked identifiers only. Source text stays in the JSON envelope with its provenance. */
export function recommendationText(env: Envelope, comparison: Comparison, context: Context) {
  const { leads, unrecognized, partial, ja } = context;
  const [heading, ...actions] = printEnvelope({ ...env, untrusted: [] }, "text").trimEnd().split("\n");
  const label = (en: string, jp: string) => ja ? jp : en;
  const lines = [heading];
  const list = (en: string, jp: string, ids: readonly string[]) => {
    if (ids.length) lines.push("   " + label(en, jp) + "  " + ids.join(", "));
  };
  const gaps = (row: Comparison["baseline"] | Comparison["options"][number]) => {
    list("Unmapped", "未対応の機能", row.unmapped);
    if ("unmapped_role_indexes" in row) {
      list("Open roles (from 0)", "未対応の役割（0始まり）", row.unmapped_role_indexes.map(String));
    }
  };
  list("Current products", "現在の製品", comparison.baseline.products);
  if (unrecognized) list("Unrecognized product IDs", "識別できなかった製品IDの数", [String(unrecognized)]);
  if (partial) lines.push(label("Project inventory incomplete", "プロジェクトの調査は一部のみ"));
  else if (!unrecognized && !comparison.baseline.products.length) lines.push(label("No current products reported", "既存の製品情報なし"));
  gaps(comparison.baseline);
  list("Suggested by the wording, not required", "文面からの推測（要件には含めない）", context.unconfirmed);
  const ask = env.actions.find(a => a.why.template === "recommend.name-jobs");
  if (ask) list("Capability IDs for --roles", "--roles に使える機能ID", ask.options ?? []);
  lines.push("", label("Conditional options · Fit not assessed", "条件付きの構成案 · 適合性は未評価"));
  if (!comparison.options.length) lines.push(label("No design identified. Check the open questions below.", "構成案を特定できません。下の確認事項をご覧ください。"));
  for (const [i, row] of comparison.options.entries()) {
    const name = row.id === "existing-authority"
      ? label("Keep the existing source of truth", "現在の正本を維持") : row.products.join(" + ");
    lines.push(`${i + 1}. ${name}  [${row.id}]`);
    list("Possible additions", "追加候補", row.added);
    list("Check existing setup", "既存設定を確認", row.check_existing);
    gaps(row);
    list("Plan change", "プラン変更", row.plan_changes);
    list("Purchase to check", "追加購入を確認", row.purchases);
    list("Access unresolved", "利用条件が未確認", row.access_unresolved);
    if (row.stage_conflicts.length) list("Conflicts with GA only", "正式版のみの条件に抵触", row.stage_conflicts);
    else list("Preview", "プレビュー", row.previews);
    list("Stage unknown", "提供段階が未確認", row.stage_unresolved);
  }
  lines.push(...publicationLines(context));
  list("New leads to investigate", "新たな調査候補", leads);
  lines.push("", label("Use --json for trade-offs, citations and release coverage.",
    "比較理由、引用、発表の調査範囲は --json で確認できます。"), ...actions);
  return lines.join("\n");
}
