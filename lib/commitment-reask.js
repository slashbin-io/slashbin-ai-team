const { isNothingToReport } = require("./nothing-to-report");
const { unbackedCommitments } = require("./unbacked-commitment");

/**
 * The delivery rule for a commitment re-ask. The re-ask runs final-text-only, so
 * it hands this callback its final answer and nothing else. "Nothing to report"
 * means the held answer stands: it is posted unchanged and the sentinel is not.
 * Anything else is a correction, posted alone in place of the held answer.
 *
 * @param {{ enqueue: (item: any) => void, heldItems: any[], log: object }} deps
 * @returns {{ onItem: (item: any) => void, settle: (reasked: string, original: string) => string }}
 */
function createReaskDelivery({ enqueue, heldItems, log }) {
  let corrected = false;
  return {
    onItem(item) {
      if (typeof item === "string" && isNothingToReport(item)) return;
      if (typeof item === "string" && unbackedCommitments(item).length) log.warn("Re-asked reply still carries an unbacked promise — posting");
      corrected = true;
      enqueue(item);
    },
    /** Call once the re-ask has ended; returns the text to record as the response. */
    settle(reasked, original) {
      if (corrected) return reasked;
      log.info("Re-ask found the held answer stands — posting it unchanged");
      for (const item of heldItems) enqueue(item);
      return original;
    },
  };
}

module.exports = { createReaskDelivery };
