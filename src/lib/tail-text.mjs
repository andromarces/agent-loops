/** The last `limit` code units of `text`, without a leading unpaired low surrogate. */
export function tailText(text, limit) {
  const tail = text.slice(Math.max(0, text.length - limit));
  return /^[\uDC00-\uDFFF]/.test(tail) ? tail.slice(1) : tail;
}
