/**
 * The model field for one engine on one API profile: OpenRouter's models when
 * that profile runs on them, else the engine's own. Every chat and automation
 * picker renders its model field through this.
 */
import type { ApiProfilesListing } from "shared/types/index.js";
import type { ForkProvider } from "../api";
import { modelPickerSource, type ActiveProfileRoutes } from "../utils/modelPickerSource";
import ClaudeModelSelector from "./ClaudeModelSelector";
import CodexModelSelector from "./CodexModelSelector";
import OpenRouterModelSelector from "./OpenRouterModelSelector";
import PiModelSelector from "./PiModelSelector";

interface Props {
  id?: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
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
  compact?: boolean;
}

export default function HarnessModelSelector({ provider, listing, apiProfile, fallback, fallbackPiProviderId, openRouter, compact, ...field }: Props) {
  const source = modelPickerSource({ listing, provider, apiProfile, fallback });
  if (provider === "pi") {
    return <PiModelSelector {...field} providerId={source.piProviderId ?? fallbackPiProviderId} apiProfile={apiProfile} compact={compact} />;
  }
  // Not known yet: just the field. The engine's own list would be a guess too.
  if (apiProfile === null || (openRouter ?? source.openRouter)) {
    const scope = apiProfile === null ? null : { surface: provider, apiProfile };
    return <OpenRouterModelSelector {...field} scope={scope} priorityPrefix={provider === "codex" ? "openai/" : "anthropic/"} />;
  }
  return provider === "codex" ? <CodexModelSelector {...field} /> : <ClaudeModelSelector {...field} />;
}
