import { useClaudeModelList } from "../hooks/useModelList";
import ModelCombobox, { type ModelFieldProps } from "./ModelCombobox";

/**
 * Anthropic model picker for Claude Code: the static CLI aliases
 * (opus/sonnet/haiku/opusplan), then the models the SDK reports as available
 * for the configured auth (from /system-info).
 */
export default function ClaudeModelSelector(field: ModelFieldProps) {
  return <ModelCombobox {...field} list={useClaudeModelList(field.value)} />;
}
