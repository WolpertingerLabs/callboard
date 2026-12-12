/**
 * Callboard's own refusal of a turn's model or effort, raised before any
 * request is sent.
 *
 * Typed so a caller can tell it apart from a provider failure: its message is
 * built only from settings (model id, provider, effort), never from a prompt
 * or a provider's response, so it is safe to log. `quickCompletion` relies on
 * that and logs no other error text.
 *
 * In its own module, not `modelCatalog.ts`, so code that only needs the class
 * does not load pi itself.
 */
export class PiModelRefusalError extends Error {
  override readonly name = "PiModelRefusalError";
  constructor(
    readonly code: "model_not_in_catalog" | "model_not_listed" | "effort_not_expressible",
    message: string,
  ) {
    super(message);
  }
}
