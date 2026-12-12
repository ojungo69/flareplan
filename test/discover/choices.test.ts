import { expect, it } from "vitest";
import { designs } from "../../src/discover/choices.ts";
import { goalQuery } from "../../src/discover/goal.ts";

const choose = (text: string) => designs(goalQuery(text), []).map(o => o.id);
it.each([
  ["Use a coding agent with Git repositories and isolated shell builds", "isolated-repository"],
  ["JavaScript from tenants must run in isolation. No shell or native binaries.", "runtime-script"],
  ["Set up a schedule for a daily job. No new queue.", "single-service"],
  ["Keep original video files in object storage. We do not need video streaming.", "store-originals"],
  ["動画配信は不要。大きなファイルを保存したい", "store-originals"],
  ["画像を保存したい。リサイズは不要。", "store-originals"],
  ["A bursty webhook must wait for approval and retry internal steps", "admit-and-resume"],
  ["A webhook should trigger retries and idempotent delivery", "buffer-jobs"],
  ["One winner for a booking and WebSocket live updates", "write-and-notify"],
  ["Use PostgreSQL as the existing authority to prevent double bookings", "existing-authority"],
  ["Use durable event logs with replay for independent consumers", "event-history"],
  ["SQL queries over Iceberg tables stored on R2", "query-tables"],
  ["デプロイなしで機能を段階的に公開", "feature-exposure"],
  ["20%ずつ利用者の機能を有効化しデプロイなしで切り替えたい", "feature-exposure"],
  ["既存のチャットモデルにリクエスト制限とコスト監視を加えたい", "model-controls"],
  ["Keep repositories for each coding agent. Git history only, no shell access", "single-service"],
  ["Compare managed retrieval and custom embeddings for semantic search", "managed-index"],
  ["フォームスパムを防ぎレート制限をかけたい", "form-abuse"],
])("uses the purpose of %s", (text, expected) => expect(choose(text)).toContain(expected));

it("keeps preservation of availability distinct from feature exclusion", () => {
  expect(choose("Never lose a queue message. A dead letter queue must be monitored.")).toContain("buffer-jobs");
  expect(choose("Use an isolated shell with no network access for each coding agent")).toContain("isolated-session");
  expect(choose("画像を保存しないといけない")).toContain("store-originals");
  expect(choose("Queue the incoming jobs without waiting for completion.")).toContain("buffer-jobs");
});

it("does not turn excluded services or an incidental script mention into a design", () => {
  expect(choose("No new queue. Just a daily scheduled job to compact a database.")).not.toContain("buffer-jobs");
  expect(choose("I do not want queues. Avoid new queue infrastructure.")).not.toContain("buffer-jobs");
  expect(choose("動画配信は必要ありません。画像を保存したい")).not.toContain("playback");
  expect(choose("Save images without resizing or generating thumbnails.")).not.toContain("image-variants");
  expect(choose("A JavaScript library for a calendar")).not.toContain("runtime-script");
});

it("keeps a known external truth authoritative despite keywords from a migration idea", () => {
  const terms = goalQuery("prevent double booking in D1");
  const options = designs(terms, [], { key: "booking", statement: "", title: "", priority: "must", capabilities: ["single-winner"],
    semantics: { source_of_truth: "external", external_writers: ["batch"] } });
  expect(options.map(o => o.id)).toEqual(["existing-authority"]);
});

it.each([
  ["Create a preview URL for each pull request on the static site.", ["pages"], ["pages"]],
  ["Run a join on the existing SQLite tables without copying their data.", ["d1"], ["d1"]],
  ["Our global store is read by key. Delayed updates are fine.", ["kv"], ["kv"]],
  ["Send a message on S3 object creation after each upload completes", [], ["r2", "queues"]],
  ["Review steps may pause for a human to approve the application and resume after a callback.", [], ["workflows"]],
  ["来客に待ち時間を表示し、空きができたら順番に入場させる", [], ["waiting-room"]],
  ["Private app for a workforce with group access and sign-in through Okta", [], ["cloudflare-one/access-controls/policies"]],
  ["Keep two origin servers and fail over on a failed health check", ["dns"], ["load-balancing"]],
  ["動画を視聴者の回線に応じた画質で再生する", [], ["stream"]],
  ["S3 API 対応のバケットに置いた原本から変換した WebP 画像をその場で作りたい", [], ["r2", "images"]],
  ["フォームにボット対策ウィジェットを埋め込み、サーバー側で検証する", [], ["turnstile"]],
  ["バケットにある古いオブジェクトを日数に応じて自動削除", ["r2"], ["r2"]],
  ["Use a separate shared SQL database for reporting across isolated rooms with WebSocket broadcasts.", ["workers"], ["durable-objects", "d1"]],
] as const)("looks for a required role even in a longer request about %s", (text, current, expected) => {
  const paths = designs(goalQuery(text), [...current]);
  expect(paths.some(row => expected.every(id => row.products.includes(id)))).toBe(true);
});

it("distinguishes an embedded widget from a vector embedding and a bucket policy from a scheduler", () => {
  const widget = "迷惑な自動投稿を防ぐボット対策のウィジェットをフォームに埋め込みたい";
  expect(choose(widget)).not.toContain("custom-index");
  expect(choose("定期ジョブを運用する余裕がない。バケットのファイルは期限に応じて自動削除したい")).not.toContain("single-service");
  expect(choose("Use existing MySQL and pool connections from Workers for lower SQL latency.")).not.toContain("guarded-write");
});

it("keeps access and maturity open for a design component missing its evidence row", async () => {
  const { compareDesigns } = await import("../../src/discover/design-comparison.ts");
  const terms = goalQuery("host a private Git remote");
  const output = compareDesigns(designs(terms, []), [], [], terms.capabilities, { groups: [], ga: true, omit: new Set() });
  expect(output.options[0]).toMatchObject({
    products: ["artifacts"], access_unresolved: ["artifacts"], stage_unresolved: ["artifacts"], fit: "not_assessed",
  });
});
