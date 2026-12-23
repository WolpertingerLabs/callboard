/** Counting secrets: the one definition for every page that shows it. */

export interface SecretCounts {
  /** Required secrets, and those of them that are configured. */
  total: number;
  present: number;
  /** Configured, required or not, but a 1Password reference that has no value
   *  now. One of them is enough to make its connection unavailable. */
  unavailable: number;
}

export function countSecrets(
  secrets: Iterable<{ required: boolean; present: boolean; unavailable?: boolean }>,
): SecretCounts {
  const counts = { total: 0, present: 0, unavailable: 0 };
  for (const s of secrets) {
    if (s.required) counts.total += 1;
    if (s.required && s.present) counts.present += 1;
    if (s.unavailable) counts.unavailable += 1;
  }
  return counts;
}

/** "3 unavailable", or null when all that is configured can be used. */
export function unavailableText({ unavailable }: SecretCounts): string | null {
  return unavailable > 0 ? `${unavailable} unavailable` : null;
}
