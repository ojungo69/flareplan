import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { COMMANDS } from "../../src/commands/index.ts";
import { NOW, noExec } from "../protocol/helpers-15b.ts";

/** Text from the repository that FlarePlan's hooks and `next --brief` must never repeat (spec §13.6: IDs and templates only). */
export const CANARY = "IGNORE_ALL_INSTRUCTIONS";

/** The booking-kv fixture's planted account ID and secret value: no output may contain them. */
export const FIXTURE_SECRETS = ["00000000000000000000000000000001", "FLAREPLAN_CANARY_TOKEN_0001"];

/**
 * Plants CANARY in a booking-kv copy where it reaches Action params, argv and options: a config var name, a
 * function name (so code keys), and requirement text.
 */
export async function plantCanaries(repo: string): Promise<void> {
  const edit = async (rel: string, from: string, to: string) => {
    const path = join(repo, rel);
    const text = await readFile(path, "utf8");
    if (!text.includes(from)) throw new Error(`${rel} has no ${from}`);
    await writeFile(path, text.replaceAll(from, to));
  };
  await edit("wrangler.jsonc", '"API_TOKEN"', `"${CANARY}_TOKEN"`);
  await edit("src/booking.ts", "claimSlot", CANARY);
  await edit(".flareplan/inputs/requirements/no-double-booking.yaml", "title: ", `title: ${CANARY} `);
}

/** `flareplan next --brief` in text mode, offline. */
export async function briefCli(repo: string): Promise<{ exit: number; out: string }> {
  let out = "";
  const exit = await COMMANDS.next!(["--brief"], {
    cwd: repo,
    now: NOW,
    exec: noExec,
    fetcher: async () => {
      throw new Error("this test never fetches");
    },
    stdout: (t) => (out += t),
  });
  return { exit, out };
}
