import { usePiModelList } from "../hooks/useModelList";
import ModelCombobox, { type ModelFieldProps } from "./ModelCombobox";

interface Props extends ModelFieldProps {
  /** Which pi provider's catalog to offer. Empty falls back to `openrouter`. */
  providerId?: string;
  /** The pi API profile whose key's OpenRouter models to list; `""` is the active one, `null` not known yet ("Loading…"). */
  apiProfile: string | null;
  /** Smaller metrics for the inline (sidebar) placement. */
  compact?: boolean;
}

/**
 * Model picker for pi chats.
 *
 * Empty means "use the default from Settings → API". Anything typed is sent
 * as-is, and for OpenRouter a slug newer than the bundled catalog genuinely
 * runs: `findPiModel` synthesizes a definition for it. For other providers
 * there is nothing to synthesize a transport from, so an unknown slug still
 * degrades to pi's own default rather than failing the turn.
 */
export default function PiModelSelector({ providerId, apiProfile, compact, ...field }: Props) {
  return <ModelCombobox {...field} compact={compact} list={usePiModelList(field.value, providerId, apiProfile)} />;
}
