/**
 * The instruction every scheduled cron job's prompt ends with (owner, 2026-12-15:
 * "i only want actionable posts into discord"). A scheduled run posts only when
 * it asks a named person to act; otherwise it answers with the placeholder
 * isNothingToReport() already suppresses, so jobChannelSender drops the post.
 * The token is the existing "nothing to report", not a new one.
 */
const ACTIONABLE_ONLY_INSTRUCTION =
  "Posting rule for this scheduled run: post only if your message asks a named person to do something, " +
  "or reports a change they must act on. If nothing is actionable, or the only content is an unchanged " +
  "status or hold already reported, reply with exactly: nothing to report";

/** @param {string} prompt a scheduled job's own prompt */
function withActionableOnly(prompt) {
  return `${prompt}\n\n${ACTIONABLE_ONLY_INSTRUCTION}`;
}

module.exports = { ACTIONABLE_ONLY_INSTRUCTION, withActionableOnly };
