import { useCodexModelList } from "../hooks/useModelList";
import ModelCombobox, { type ModelFieldProps } from "./ModelCombobox";

/** OpenAI model picker for Codex, from the backend's Codex catalog. The CLI validates the model server-side. */
export default function CodexModelSelector(field: ModelFieldProps) {
  return <ModelCombobox {...field} list={useCodexModelList(field.value)} />;
}
