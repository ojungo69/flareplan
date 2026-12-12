import { describe, expect, it } from "vitest";
import { guessCapabilities } from "../../src/discover/lexicon.ts";

const ids = (text: string) => guessCapabilities(text).map((g) => g.capability);

describe("guessCapabilities", () => {
  it("finds single-winner in the case 01 text, which names no product", () => {
    expect(ids("When two customers try to book the same table at the same moment, exactly one of them may get it.")).toContain("single-winner");
  });

  it("finds single-winner in Japanese, with or without spaces and in full-width digits", () => {
    expect(ids("同じ予約枠に同時に要求が来ても確定は1件")).toContain("single-winner");
    expect(ids("確定は １ 件 だけ")).toContain("single-winner");
    expect(ids("二重予約を防ぐ")).toContain("single-winner");
  });

  it("returns the lexicon keyword, never the requirement's own words", () => {
    const [hit] = guessCapabilities("Exactly ONE winner, please");
    expect(hit).toEqual({ capability: "single-winner", matched: "exactly one" });
  });

  it("distinguishes asking to save an image or file from processing it without saving", () => {
    for (const request of ["ファイルを保存", "画像を保存したい", "画像を保存しないといけない", "画像を保存しながら変換する", "画像を保存せず、別のファイルを保存する"]) {
      expect(ids(request), request).toContain("object-storage");
    }
    for (const request of ["ファイルを保存せずに処理する", "画像を保存しないで配信したい", "画像を保存する必要がない", "ファイルを保存しません", "大きなファイルを保存しない", "Do not store images"]) {
      expect(ids(request), request).not.toContain("object-storage");
    }
  });

  it("distinguishes an obligation to save from permission to skip it", () => {
    expect(ids("大きなファイルを保存しなくてはならない")).toContain("object-storage");
    expect(ids("画像を保存しなくてはいけない")).toContain("object-storage");
    expect(ids("画像を保存しないといけません")).toContain("object-storage");
    expect(ids("画像を保存しなくてもよい")).not.toContain("object-storage");
  });

  it.each([
    "画像を保存しないという要件", "ファイルを保存しないとき", "画像を保存してはいけません",
    "画像を保存してはならない", "画像を保存するな", "ファイルを保存禁止", "画像の保存は不要",
  ])("keeps the negation in %s", (request) => {
    expect(ids(request)).not.toContain("object-storage");
  });

  it("retains a conditional storage request", () => {
    expect(ids("画像を保存するなら何を使う？")).toContain("object-storage");
  });

  it("matches ASCII keywords as whole words with a plain suffix only", () => {
    expect(ids("we keep files in storage")).not.toContain("managed-retrieval");
    expect(ids("use RAG over our docs")).toContain("managed-retrieval");
    expect(ids("jobs go through message queues")).toContain("async-messaging");
    expect(ids("we run PostgreSQL")).not.toContain("sql-relational");
  });

  it("returns nothing for text that asks for nothing", () => {
    expect(guessCapabilities("")).toEqual([]);
    expect(guessCapabilities("make it nicer")).toEqual([]);
  });
});

it("keeps transactional email separate from database transactions even in a mixed request", () => {
  const caps = (q: string) => guessCapabilities(q).map(x => x.capability);
  expect(caps("トランザクションメールを送信したい")).toEqual(["transactional-email"]);
  expect(caps("トランザクション メールを送り、DB のトランザクションを使う")).toEqual(
    expect.arrayContaining(["transactional-email", "multi-statement-transaction"]));
});
