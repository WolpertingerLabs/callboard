/**
 * The model field for one engine on one API profile: OpenRouter's models when
 * that profile runs on them, else the engine's own. Every chat and automation
 * picker renders its model field through this.
 *
 * It is always the same mounted field: only the list handed to it changes when
 * the profile becomes known or is switched, so typing is never interrupted.
 */
import type { ApiProfilesListing } from "shared/types/index.js";
import type { ForkProvider } from "../api";
import { modelPickerSource, type ActiveProfileRoutes } from "../utils/modelPickerSource";
import { useClaudeModelList, useCodexModelList, useOpenRouterModelList, usePiModelList } from "../hooks/useModelList";
import ModelCombobox, { type ModelFieldProps } from "./ModelCombobox";

interface Props extends ModelFieldProps {
  provider: ForkProvider;
  listing: ApiProfilesListing | null;
  /** The profile the model will run on: its id, `""` for whichever is active, `null` when not known yet. */
  apiProfile: string | null;
  /** The active profile's routes, for a daemon whose listing doesn't say. */
  fallback: ActiveProfileRoutes;
  /** The pi provider, likewise. */
  fallbackPiProviderId?: string;
  /** Overrides the decision where the caller knows more (Codex routed by its own config.toml). */
  openRouter?: boolean;
  /** With a `null` profile: it isn't being loaded, the user has yet to choose it. */
  choosesProfile?: boolean;
  compact?: boolean;
}

/** Another engine's field is a different field: its text, and an open dropdown, don't carry over. */
export default function HarnessModelSelector(props: Props) {
  return <HarnessModelField key={props.provider} {...props} />;
}

function HarnessModelField({ provider, listing, apiProfile, fallback, fallbackPiProviderId, openRouter, choosesProfile = false, compact, ...field }: Props) {
  const source = modelPickerSource({ listing, provider, apiProfile, fallback });
  const pi = provider === "pi";
  const known = apiProfile !== null;
  const viaOpenRouter = openRouter ?? source.openRouter;
  const native = known && !pi && !viaOpenRouter;
  // One hook per list, and only the one in use loads anything.
  const lists = {
    pi: usePiModelList(field.value, source.piProviderId ?? fallbackPiProviderId, pi ? apiProfile : null),
    openRouter: useOpenRouterModelList(
      field.value,
      known && !pi && viaOpenRouter ? { surface: provider, apiProfile } : null,
      provider === "codex" ? "openai/" : "anthropic/",
    ),
    codex: useCodexModelList(field.value, native && provider === "codex"),
    claude: useClaudeModelList(field.value, native && provider === "claude-code"),
  };
  const list = pi ? lists.pi : !native ? lists.openRouter : provider === "codex" ? lists.codex : lists.claude;
  return <ModelCombobox {...field} list={list} compact={compact} unlistedNote={choosesProfile ? "Choose an API profile to list its models." : undefined} />;
}
