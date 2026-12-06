import { FlareplanError } from "../../core/errors.ts";
import type { StateRoot } from "../../core/paths.ts";
import type { AccountSnapshot } from "../../core/schema/account.ts";

// Owner: plan Task 9. These signatures are the P2 contract: `inspect --account` saves a snapshot, and
// loadModel reads the latest one for check and review. The stub keeps no snapshot.

export async function loadLatestAccountSnapshot(_root: StateRoot): Promise<AccountSnapshot | null> {
  return null;
}

export async function saveAccountSnapshot(_root: StateRoot, _snapshot: AccountSnapshot): Promise<void> {
  throw new FlareplanError("E_INTERNAL", { expected: "account snapshot storage (plan Task 9)" });
}
