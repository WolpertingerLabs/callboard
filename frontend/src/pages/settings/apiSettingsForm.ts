import { formatOpenRouterRequestParams, validateOpenRouterRequestParamsText, type AgentSettings } from "shared/types/index.js";

/**
 * The editable fields of the API settings page, as the inputs hold them.
 *
 * Mirrors the override fields on {@link AgentSettings}, with one difference
 * that is the whole reason this is its own type: every free-text field is a
 * plain string (`""` for "not set").
 */
export interface ApiSettingsForm {
  apiBaseUrl: string;
  apiKey: string;
  authToken: string;
  model: string;
  defaultOpusModel: string;
  defaultSonnetModel: string;
  defaultHaikuModel: string;
  subagentModel: string;
  // Binary overrides — "run my copy, not the one you found". Two engines have
  // one; pi is an in-process library with no subprocess to point
  // elsewhere, so it gets no field rather than a disabled one.
  pathToClaudeCodeExecutable: string;
  codexPathOverride: string;
  // Claude Code → OpenRouter endpoint routing
  claudeCodeUseOpenRouter: boolean;
  claudeCodeOpenRouterApiKey: string;
  claudeCodeOpenRouterBaseUrl: string;
  // Model overrides while routed through OpenRouter. Deliberately separate from
  // the five generic model fields above so flipping the toggle doesn't leave the
  // other mode pointing at a slug its endpoint can't resolve.
  claudeCodeOpenRouterModel: string;
  claudeCodeOpenRouterOpusModel: string;
  claudeCodeOpenRouterSonnetModel: string;
  claudeCodeOpenRouterHaikuModel: string;
  claudeCodeOpenRouterSubagentModel: string;
  // Keep the claude.ai login, send it via OpenRouter with openRouterApiKey.
  // Written instantly by its checkbox, but carried here too so the page's Save
  // (a full snapshot) never sends back a stale value.
  claudeCodeSubscriptionViaOpenRouter: boolean;
  // Every Claude Code credential mode, and pi.
  disablePromptCaching: boolean;
  // OpenRouter as a service: the account key, plus the utility completions it
  // can pay for (chat titles, branch names, themes). Not a harness — see the
  // SettingsTab doc-comment in ApiSettings.tsx.
  openRouterApiKey: string;
  openRouterBaseUrl: string;
  openRouterUtilityCompletions: boolean;
  openRouterUtilityHaikuModel: string;
  openRouterUtilitySonnetModel: string;
  openRouterUtilityOpusModel: string;
  // Composer voice input, billed to the same key. Blank ⇒ DEFAULT_VOICE_MODEL.
  openRouterVoiceModel: string;
  // Message read-aloud, billed to the same key. Blank model ⇒
  // DEFAULT_READ_ALOUD_MODEL; blank voice ⇒ that model's default voice.
  openRouterTtsModel: string;
  openRouterTtsVoice: string;
  piProviderId: string;
  piModel: string;
  piApiKey: string;
  piBaseUrl: string;
  // pi's own prompt-cache switch. Unset in settings ⇒ shown as the old shared
  // `disablePromptCaching`, which pi's Default still follows until this is saved.
  piDisablePromptCaching: boolean;
  // Codex (alternative provider, subscription-auth) overrides.
  codexAuthMode: "subscription" | "api-key";
  codexApiKey: string;
  codexBaseUrl: string;
  codexModel: string;
  codexHome: string;
  codexSandboxMode: "read-only" | "workspace-write" | "danger-full-access";
  /** When a folder's own Claude hooks/helpers/.mcp.json may run (Code execution Allow only). */
  claudeProjectHooks: "trusted" | "always" | "never";
  // OpenRouter request parameters, as the JSON text the editor holds ("" for
  // none). Parsed on Save; the page refuses to save while one is invalid.
  claudeCodeOpenRouterRequestParams: string;
  piOpenRouterRequestParams: string;
  openRouterRequestParams: string;
  // Codex → OpenRouter endpoint routing
  codexUseOpenRouter: boolean;
  codexOpenRouterApiKey: string;
  codexOpenRouterBaseUrl: string;
  codexOpenRouterModel: string;
  // Keep the ChatGPT login, send it via OpenRouter (experimental).
  codexSubscriptionViaOpenRouter: boolean;
}

/** The form before settings have loaded — what every field read as at mount. */
export const EMPTY_API_SETTINGS_FORM: ApiSettingsForm = formFromSettings({});

/**
 * Seed the form from the settings the daemon returned.
 *
 * Secrets arrive masked (`••••` plus the last four) and are taken as-is: the
 * page's Save sends every field back, and the daemon reads an untouched mask
 * as "keep the saved value". Only a field the user cleared or replaced changes.
 */
export function formFromSettings(s: AgentSettings): ApiSettingsForm {
  return {
    apiBaseUrl: s.apiBaseUrl ?? "",
    apiKey: s.apiKey ?? "",
    authToken: s.authToken ?? "",
    model: s.model ?? "",
    defaultOpusModel: s.defaultOpusModel ?? "",
    defaultSonnetModel: s.defaultSonnetModel ?? "",
    defaultHaikuModel: s.defaultHaikuModel ?? "",
    subagentModel: s.subagentModel ?? "",
    pathToClaudeCodeExecutable: s.pathToClaudeCodeExecutable ?? "",
    codexPathOverride: s.codexPathOverride ?? "",
    // The stored flag, and nothing else. Seeding an unsaved `true` from a
    // detected environment made the control claim a routing the daemon was
    // not doing: both backend predicates start `if (!flag) return false`, and
    // an unsaved flag is `undefined`, so the session took the native branch
    // while Settings showed OpenRouter and New Chat showed Anthropic. The
    // "Detected OpenRouter in your environment" banner is where that env gets
    // mentioned; it invites the click rather than faking it.
    claudeCodeUseOpenRouter: Boolean(s.claudeCodeUseOpenRouter),
    claudeCodeOpenRouterApiKey: s.claudeCodeOpenRouterApiKey ?? "",
    claudeCodeOpenRouterBaseUrl: s.claudeCodeOpenRouterBaseUrl ?? "",
    claudeCodeOpenRouterModel: s.claudeCodeOpenRouterModel ?? "",
    claudeCodeOpenRouterOpusModel: s.claudeCodeOpenRouterOpusModel ?? "",
    claudeCodeOpenRouterSonnetModel: s.claudeCodeOpenRouterSonnetModel ?? "",
    claudeCodeOpenRouterHaikuModel: s.claudeCodeOpenRouterHaikuModel ?? "",
    claudeCodeOpenRouterSubagentModel: s.claudeCodeOpenRouterSubagentModel ?? "",
    claudeCodeSubscriptionViaOpenRouter: Boolean(s.claudeCodeSubscriptionViaOpenRouter),
    disablePromptCaching: Boolean(s.disablePromptCaching),
    openRouterApiKey: s.openRouterApiKey ?? "",
    openRouterBaseUrl: s.openRouterBaseUrl ?? "",
    openRouterUtilityCompletions: Boolean(s.openRouterUtilityCompletions),
    openRouterUtilityHaikuModel: s.openRouterUtilityHaikuModel ?? "",
    openRouterUtilitySonnetModel: s.openRouterUtilitySonnetModel ?? "",
    openRouterUtilityOpusModel: s.openRouterUtilityOpusModel ?? "",
    openRouterVoiceModel: s.openRouterVoiceModel ?? "",
    openRouterTtsModel: s.openRouterTtsModel ?? "",
    openRouterTtsVoice: s.openRouterTtsVoice ?? "",
    piProviderId: s.piProviderId ?? "",
    piModel: s.piModel ?? "",
    piApiKey: s.piApiKey ?? "",
    piBaseUrl: s.piBaseUrl ?? "",
    piDisablePromptCaching: s.piDisablePromptCaching ?? Boolean(s.disablePromptCaching),
    codexAuthMode: s.codexAuthMode ?? "subscription",
    codexApiKey: s.codexApiKey ?? "",
    codexBaseUrl: s.codexBaseUrl ?? "",
    codexModel: s.codexModel ?? "",
    codexHome: s.codexHome ?? "",
    codexSandboxMode: s.codexSandboxMode ?? "workspace-write",
    claudeProjectHooks: s.claudeProjectHooks ?? "trusted",
    // Stored flag only, for the reason above — and more sharply here, since a
    // detected Codex env with no endpoint override does not route at all.
    codexUseOpenRouter: Boolean(s.codexUseOpenRouter),
    codexOpenRouterApiKey: s.codexOpenRouterApiKey ?? "",
    codexOpenRouterBaseUrl: s.codexOpenRouterBaseUrl ?? "",
    codexOpenRouterModel: s.codexOpenRouterModel ?? "",
    codexSubscriptionViaOpenRouter: Boolean(s.codexSubscriptionViaOpenRouter),
    claudeCodeOpenRouterRequestParams: formatOpenRouterRequestParams(s.claudeCodeOpenRouterRequestParams),
    piOpenRouterRequestParams: formatOpenRouterRequestParams(s.piOpenRouterRequestParams),
    openRouterRequestParams: formatOpenRouterRequestParams(s.openRouterRequestParams),
  };
}

/**
 * The body of the page's Save: every field on the form, every time.
 *
 * A full snapshot rather than a delta, and that is the existing contract, not
 * an oversight to fix here — the instant-save Credentials controls are the
 * page's delta writers.
 */
export function settingsFromForm(form: ApiSettingsForm): Partial<AgentSettings> {
  return {
    apiBaseUrl: form.apiBaseUrl,
    apiKey: form.apiKey,
    authToken: form.authToken,
    model: form.model,
    defaultOpusModel: form.defaultOpusModel,
    defaultSonnetModel: form.defaultSonnetModel,
    defaultHaikuModel: form.defaultHaikuModel,
    subagentModel: form.subagentModel,
    pathToClaudeCodeExecutable: form.pathToClaudeCodeExecutable,
    claudeCodeUseOpenRouter: form.claudeCodeUseOpenRouter,
    claudeCodeOpenRouterApiKey: form.claudeCodeOpenRouterApiKey,
    claudeCodeOpenRouterBaseUrl: form.claudeCodeOpenRouterBaseUrl,
    claudeCodeOpenRouterModel: form.claudeCodeOpenRouterModel,
    claudeCodeOpenRouterOpusModel: form.claudeCodeOpenRouterOpusModel,
    claudeCodeOpenRouterSonnetModel: form.claudeCodeOpenRouterSonnetModel,
    claudeCodeOpenRouterHaikuModel: form.claudeCodeOpenRouterHaikuModel,
    claudeCodeOpenRouterSubagentModel: form.claudeCodeOpenRouterSubagentModel,
    claudeCodeSubscriptionViaOpenRouter: form.claudeCodeSubscriptionViaOpenRouter,
    disablePromptCaching: form.disablePromptCaching,
    openRouterApiKey: form.openRouterApiKey,
    openRouterBaseUrl: form.openRouterBaseUrl,
    openRouterUtilityCompletions: form.openRouterUtilityCompletions,
    openRouterUtilityHaikuModel: form.openRouterUtilityHaikuModel,
    openRouterUtilitySonnetModel: form.openRouterUtilitySonnetModel,
    openRouterUtilityOpusModel: form.openRouterUtilityOpusModel,
    openRouterVoiceModel: form.openRouterVoiceModel,
    openRouterTtsModel: form.openRouterTtsModel,
    openRouterTtsVoice: form.openRouterTtsVoice,
    piProviderId: form.piProviderId,
    piModel: form.piModel,
    piApiKey: form.piApiKey,
    piBaseUrl: form.piBaseUrl,
    piDisablePromptCaching: form.piDisablePromptCaching,
    // Codex provider settings. Auth mode + sandbox mode are enums with a
    // defined default, so they're always sent; the key/url/model/home are
    // free-text overrides that fall back to the ambient env when empty.
    codexAuthMode: form.codexAuthMode,
    codexApiKey: form.codexApiKey,
    codexBaseUrl: form.codexBaseUrl,
    codexModel: form.codexModel,
    codexHome: form.codexHome,
    codexPathOverride: form.codexPathOverride,
    codexSandboxMode: form.codexSandboxMode,
    claudeProjectHooks: form.claudeProjectHooks,
    codexUseOpenRouter: form.codexUseOpenRouter,
    codexOpenRouterApiKey: form.codexOpenRouterApiKey,
    codexOpenRouterBaseUrl: form.codexOpenRouterBaseUrl,
    codexOpenRouterModel: form.codexOpenRouterModel,
    codexSubscriptionViaOpenRouter: form.codexSubscriptionViaOpenRouter,
    // "" clears, like every free-text field; otherwise the parsed object.
    claudeCodeOpenRouterRequestParams: requestParamsForSave(form.claudeCodeOpenRouterRequestParams),
    piOpenRouterRequestParams: requestParamsForSave(form.piOpenRouterRequestParams),
    openRouterRequestParams: requestParamsForSave(form.openRouterRequestParams),
  };
}

/** The request-parameter fields of the form. */
export const REQUEST_PARAMS_FORM_FIELDS = ["claudeCodeOpenRouterRequestParams", "piOpenRouterRequestParams", "openRouterRequestParams"] as const;

/**
 * The body value for one request-parameters text: the parsed object, `""` to
 * clear, or `undefined` (left out of the body, so the stored value is kept)
 * when the text is invalid. Save refuses an invalid VISIBLE field
 * (requestParamsFormError); an invalid draft in a field the current routing
 * hides is neither saved nor allowed to block Save, and the reload after Save
 * replaces it with the stored value.
 */
function requestParamsForSave(text: string): AgentSettings["openRouterRequestParams"] {
  const { value, errors } = validateOpenRouterRequestParamsText(text);
  if (errors.length > 0) return undefined;
  return (value ?? "") as AgentSettings["openRouterRequestParams"];
}

type RequestParamsFormField = (typeof REQUEST_PARAMS_FORM_FIELDS)[number];

/**
 * The request-parameter fields the page renders for this form: Claude Code's
 * only with the OpenRouter credential, pi's only on the `openrouter` provider
 * (blank means openrouter), the OpenRouter tab's always.
 */
export function visibleRequestParamsFields(form: ApiSettingsForm): RequestParamsFormField[] {
  return REQUEST_PARAMS_FORM_FIELDS.filter((field) => {
    if (field === "claudeCodeOpenRouterRequestParams") return form.claudeCodeUseOpenRouter;
    if (field === "piOpenRouterRequestParams") return (form.piProviderId.trim() || "openrouter") === "openrouter";
    return true;
  });
}

/** Why Save must refuse: the first VISIBLE request-parameters field whose JSON is invalid, or undefined. */
export function requestParamsFormError(form: ApiSettingsForm): string | undefined {
  const names: Record<RequestParamsFormField, string> = {
    claudeCodeOpenRouterRequestParams: "Claude Code → OpenRouter request parameters",
    piOpenRouterRequestParams: "pi → OpenRouter request parameters",
    openRouterRequestParams: "OpenRouter request parameters",
  };
  for (const field of visibleRequestParamsFields(form)) {
    const { errors } = validateOpenRouterRequestParamsText(form[field]);
    if (errors.length > 0) return `${names[field]}: ${errors[0]} Fix it before saving.`;
  }
  return undefined;
}

/**
 * Whether two form values of `key` mean the same thing. Request-parameter
 * texts compare by their parsed value when both parse, so reformatting alone
 * (whitespace, a blank line) is not an unsaved change; everything else
 * compares as is.
 */
export function sameFormValue(key: keyof ApiSettingsForm, a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!(REQUEST_PARAMS_FORM_FIELDS as readonly string[]).includes(key) || typeof a !== "string" || typeof b !== "string") return false;
  const pa = validateOpenRouterRequestParamsText(a);
  const pb = validateOpenRouterRequestParamsText(b);
  if (pa.errors.length > 0 || pb.errors.length > 0) return false;
  return JSON.stringify(pa.value ?? null) === JSON.stringify(pb.value ?? null);
}
