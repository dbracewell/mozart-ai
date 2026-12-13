// Template whitespace for htm (used by web/ui.ts). Pure.

/**
 * htm drops whitespace that contains a line break, which joins words whenever a formatter wraps a
 * template ("Changed" + link → "Changedfeatures.md"). This reads line breaks as HTML does: one space,
 * except between two tags, where it is dropped. Normalised strings are cached, so htm's own cache
 * (keyed by the strings array) still works.
 */
export function normalizeTemplate(strings: readonly string[]): string[] {
  return strings.map((str, i) =>
    str.replace(/\s*\n\s*/g, (m: string, off: number) => {
      const prev = off > 0 ? str[off - 1] : i === 0 ? ">" : "";
      const end = off + m.length;
      const next = end < str.length ? str[end] : i === strings.length - 1 ? "<" : "";
      return prev === ">" && next === "<" ? "" : " ";
    }),
  );
}
