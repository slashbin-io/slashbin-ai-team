/**
 * A promise of progress in a reply to a PERSON that names nothing real.
 *
 * "Waiting to be merged", "lands next", "doing X now", an ETA: each claims work
 * exists. The prompt rule (name the card, PR or running process, or say "not
 * started") was loaded and broken five times in one day (2026-12-15, a sold-out
 * upsell card promised in a channel for a script that did not exist). This
 * enforces it on the outgoing text, as lib/non-reply.js does for the non-reply.
 *
 * Interactive runs only. Per sentence: flagged when it matches a commitment
 * pattern, carries no backing token, and does not say "not started". Bare future
 * tense ("will") is not a commitment pattern. No I/O.
 */

const TIME = "\\d{1,2}(?::\\d{2})?\\s?(?:am|pm)";
const COMMITMENT = new RegExp(
  [
    "waiting\\s+(?:on|to\\s+be|for)\\s+(?:a\\s+|the\\s+)?merg",
    "\\b(?:lands?|ships?)\\s+next\\b",
    "\\bnext\\s+up\\b",
    "\\b(?:doing|working\\s+on|running|building)\\s+\\w+(?:\\s+\\w+){0,3}\\s+now\\b",
    "\\bin\\s+progress\\b",
    "\\bunder\\s?way\\b",
    "I['’]?ll\\s+(?:have|land|ship|file|post)\\b",
    `\\bby\\s+(?:tonight|tomorrow|end\\s+of\\s+(?:the\\s+)?day|${TIME})`,
  ].join("|"),
  "i",
);
const ETA = /\bETA\b/;

const BACKING = [
  /\b(?:PR|issue|card)\s?#?\d+/i,
  /(?<!order\s)(?<!order)#\d+/i,
  /\b[A-Z]{2,}-\d+\b/,
  /\bpid\s?\d+/i,
];
const NOT_STARTED = /not\s+started/i;

function sentences(text) {
  return String(text ?? "").split(/(?<=[.!?;])\s+|\n+/).map((s) => s.trim()).filter(Boolean);
}

/**
 * @param {unknown} text one message the run was about to post
 * @returns {string[]} the sentences that promise progress without naming an artifact; [] when clean
 */
function unbackedCommitments(text) {
  return sentences(text).filter(
    (s) => (COMMITMENT.test(s) || ETA.test(s)) && !BACKING.some((re) => re.test(s)) && !NOT_STARTED.test(s),
  );
}

/**
 * The follow-up turn that makes the run restate the promise with its artifact, or say "not started".
 * Two ways out: the held answer stands (the exact words "nothing to report", suppressed, and the
 * held answer is posted as it was), or it does not (the corrected answer, posted as its own message).
 */
function commitmentCorrection(found) {
  const quoted = (Array.isArray(found) ? found : [found]).map((s) => `- ${s}`).join("\n").slice(0, 1500);
  return [
    "Your last reply was held back and not posted yet. It promised progress without naming what backs it:",
    "",
    quoted,
    "",
    'A promise, an ETA or a "doing X now" names a card, a PR or a running process (a PR #, an issue #, a card id, a pid). If nothing is filed or running, say "not started". Check which it is.',
    "",
    'If the held reply is right as it stands, reply with exactly: nothing to report. It will be posted unchanged and those words are never shown. Do not explain, apologise or say it was right.',
    "Otherwise reply with the full corrected answer only: it is posted in place of the held reply. Do not book a check to watch for the progress.",
  ].join("\n");
}

module.exports = { unbackedCommitments, commitmentCorrection };
