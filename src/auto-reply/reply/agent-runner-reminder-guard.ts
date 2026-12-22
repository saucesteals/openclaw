import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { loadCronJobsStore } from "../../cron/store.js";
import { copyReplyPayloadMetadata, isReplyPayloadStatusNotice } from "../reply-payload.js";
import type { ReplyPayload } from "../types.js";

const NO_REMINDER_CREATED_NOTE =
  "Note: I didn’t create a reminder or automation in this turn. Check whether it already exists before asking me to schedule it.";

const SIMPLE_REMINDER_TIME =
  / (?:for|on|at)(?:(?: at)? (?:\d{1,2}(?::\d{2})?(?: ?[ap]m)?|today|tomorrow|tonight|noon|midnight|morning|afternoon|evening|(?:mon|tues|wednes|thurs|fri|satur|sun)days?)){1,3}$/;
const DIRECT_REMINDER_CONFIRMATIONS = [
  /^(?:done[!.,]? )?i(?:['’]ve| have)? (?:(?:already|just|now) )?(?:set(?: up)?|created|scheduled|added) (?:a|an|the|your) (?:(?:daily|weekly|monthly|recurring) )?(?:reminder|automation|cron job|scheduled job)s?$/,
  /^(?:(?:your|the) reminder (?:is|has been) (?:set|scheduled|created)|done[!.,]? (?:(?:your|the) )?reminder (?:is )?set)$/,
];

function resolveReminderNote(text: string, checkCompletion: boolean): string | undefined {
  if (!checkCompletion) {
    return undefined;
  }
  const claim = normalizeLowercaseStringOrEmpty(text)
    .trim()
    .replace(/[.!]$/, "")
    .replace(SIMPLE_REMINDER_TIME, "");
  return DIRECT_REMINDER_CONFIRMATIONS.some((pattern) => pattern.test(claim))
    ? NO_REMINDER_CREATED_NOTE
    : undefined;
}

export function hasUnbackedReminderCommitment(text: string, checkCompletion = false): boolean {
  return resolveReminderNote(text, checkCompletion) !== undefined;
}

export async function hasSessionRelatedCronJobs(
  sessionKey: string | undefined,
): Promise<boolean | undefined> {
  if (!sessionKey) {
    return undefined;
  }
  try {
    const store = await loadCronJobsStore();
    return store.jobs.some((job) => job.enabled && job.sessionKey === sessionKey);
  } catch {
    return undefined;
  }
}

export function appendUnscheduledReminderNote(
  payloads: ReplyPayload[],
  checkCompletion = false,
): ReplyPayload[] {
  let appended = false;
  return payloads.map((payload) => {
    if (
      appended ||
      payload.isError ||
      isReplyPayloadStatusNotice(payload) ||
      payload.text === undefined
    ) {
      return payload;
    }
    const note = resolveReminderNote(payload.text, checkCompletion);
    if (!note) {
      return payload;
    }
    appended = true;
    return copyReplyPayloadMetadata(payload, {
      ...payload,
      text: `${payload.text.trimEnd()}\n\n${note}`,
    });
  });
}
