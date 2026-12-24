import type { OpenRouterListScope } from "../api";
import { useOpenRouterModelList } from "../hooks/useModelList";
import ModelCombobox, { type ModelFieldProps } from "./ModelCombobox";

interface Props extends ModelFieldProps {
  /** Float models whose slug starts with this to the top (e.g. "anthropic/"), while still listing every model. */
  priorityPrefix?: string;
  /** Whose key's models to list. `null` while that isn't known yet: the field says "Loading…". */
  scope: OpenRouterListScope | null;
}

export default function OpenRouterModelSelector({ priorityPrefix, scope, ...field }: Props) {
  return <ModelCombobox {...field} list={useOpenRouterModelList(field.value, scope, priorityPrefix)} />;
}
