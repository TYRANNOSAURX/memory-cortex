/** Locale-independent UTF-16 code-unit order for replay-stable identities. */
export function compareNotionStrings(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}
