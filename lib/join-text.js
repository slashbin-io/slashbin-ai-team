/**
 * Join the next text block of a turn onto the text so far.
 *
 * A turn can carry several text blocks with no tool call between them. They were
 * concatenated bare, so one ending "21.8." and the next starting "Correction:" posted as
 * "21.8.Correction:". Separate blocks are separate paragraphs.
 */
function joinText(prev, next) {
  const a = String(prev ?? ""), b = String(next ?? "");
  if (!a.trim() || !b.trim()) return a + b;
  if (/\s$/.test(a) || /^\s/.test(b)) return a + b;
  return `${a}\n\n${b}`;
}
module.exports = { joinText };
