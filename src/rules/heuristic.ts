import { configPlaintextSecret } from "./config-plaintext-secret.ts";
import { d1CheckThenAct } from "./d1-check-then-act.ts";
import { doClassDeclaration } from "./do-class-declaration.ts";
import { kvAtomicRequirement } from "./kv-atomic-requirement.ts";
import { kvFlagPropagation } from "./kv-flag-propagation.ts";
import { queuesBatchRedelivery } from "./queues-batch-redelivery.ts";
import { queuesConsumerDlq } from "./queues-consumer-dlq.ts";
import { queuesIdempotency } from "./queues-idempotency.ts";
import type { Rule } from "./types.ts";

// Heuristic rules never pass on a static match; the draft ones (the last three) do not count toward --strict.
export const HEURISTIC_RULES: readonly Rule[] = [
  kvAtomicRequirement,
  queuesBatchRedelivery,
  queuesIdempotency,
  d1CheckThenAct,
  kvFlagPropagation,
  doClassDeclaration,
  configPlaintextSecret,
  queuesConsumerDlq,
];
