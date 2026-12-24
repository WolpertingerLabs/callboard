/**
 * Case-insensitive subsequence test: every char of `query` appears in `target`
 * in order (not necessarily contiguous). "son46" matches "claude-sonnet-4-6",
 * "claop" matches "anthropic/claude-opus". How every model picker filters.
 */
export function isSubsequence(query: string, target: string): boolean {
  const q = query.toLowerCase();
  const t = target.toLowerCase();
  let i = 0;
  for (let j = 0; j < t.length && i < q.length; j++) {
    if (t[j] === q[i]) i++;
  }
  return i === q.length;
}
