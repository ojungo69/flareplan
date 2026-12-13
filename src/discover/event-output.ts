// An event delivery and a query over other tables can name different storage formats.
const rows = "(?:(?:these|the|our) )?(?:structured |raw |incoming |streaming )?events?(?: rows?| records?)?";
const transfer = [
  "(?:stream|write|send|append|deliver|export|ingest) " + rows,
  "(?:ingest|write|send|feed|deliver) (?:streaming data|event streams?)",
  "(?:stream(?:ing)? (?:data )?ingestion|streaming etl|event ingestion)",
  "(?:feed|ingest) " + rows + " continuously",
  rows + " (?:should|must) be (?:written|sent|streamed|delivered)",
].join("|");
const target = "(?:" + transfer + ") (?:to|into|as) (?:an? |the )?(?:apache )?";
const eventsJa = "(?:イベント(?:データ|行|ストリーム)?|ストリーミングデータ)を ?";
// Leave the stem available to the refusal matcher for 送らない and 送りません.
const sendJa = "送(?:信|る|り|って|(?=ら|り|って))";
export const eventRefusal = "(?<=送)(?:らない(?!といけ|となら)|りません|らず|らなくて(?:いい|よい)|ってはいけない)|" +
  "(?<=取り込|書き込)(?:まない(?!といけ|となら)|みません|まず)";

export const eventSignals = [
  ["iceberg-write", target + "iceberg(?: tables?)?",
    eventsJa + "(?:継続的に|連続して)? ?iceberg(?: ?テーブル)?に(?:取り込(?:み|む)?|" + sendJa + ")"],
  ["parquet-write", target + "parquet(?: files?)?(?: on r2)?",
    eventsJa + "parquet(?:ファイル|形式)?(?:として|で|に(?:変換して)?) ?(?:r2 ?に)?(?:書き込(?:み|む)?|保存)"],
] as const;
const formats = eventSignals.map(([id, en, ja]) => ({
  id, request: new RegExp(String.raw`\b(?:${en})\b|${ja}`),
}));

export function eventOutputs(text: string) {
  return new Set(formats.filter(format => format.request.test(text)).map(format => format.id));
}
