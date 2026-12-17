/** Text on one line (each run of whitespace becomes one space), cut to at most `max` characters with an ellipsis. */
export function excerpt(text: string, max = 80): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}
