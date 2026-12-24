/**
 * Composer voice input: the `/api/voice` REST surface.
 *
 * The browser records, converts to 16 kHz mono 16-bit PCM WAV, and uploads it
 * to `POST /api/voice/transcribe`; the daemon forwards it to OpenRouter on the
 * account-wide key (`AgentSettings.openRouterApiKey`) and answers with the
 * transcript. The transcript is only ever inserted into the composer — never
 * sent on the user's behalf.
 *
 * Message read-aloud (`POST /api/voice/speech`, `GET /api/voice/speech/models`)
 * shares this router and {@link VOICE_ERROR_CODES}; its own constants and types
 * are in `./readAloud.ts`.
 */
import type { OpenRouterListInfo } from "./openrouter.js";

/**
 * The model used when `AgentSettings.openRouterVoiceModel` is blank.
 *
 * A dedicated speech-to-text model rather than an audio-capable chat model:
 * its output is the verbatim words spoken and nothing else, so dictated text
 * has no prompt-injection surface and there is no prompt to engineer. It is the
 * cheapest mainstream transcriber on OpenRouter (about $0.0002/min), fast, and
 * multilingual.
 */
export const DEFAULT_VOICE_MODEL = "openai/whisper-large-v3-turbo";

/** Longest recording the composer will make before stopping on its own. */
export const MAX_VOICE_RECORDING_MS = 5 * 60 * 1000;

/**
 * Upload ceiling for one recording. Five minutes of 16 kHz mono 16-bit WAV is
 * 32 KB/s × 300 s ≈ 9.6 MB; the rest is headroom.
 */
export const MAX_VOICE_UPLOAD_BYTES = 12 * 1024 * 1024;

/**
 * The longest `POST /api/voice/transcribe` can take on the server: the 5 s
 * model-kind lookup cap, three 45 s upstream attempts, and 2 s of backoff
 * between them. A client timeout should sit comfortably above this. Pinned
 * against the backend's own constants in voice-transcription.test.ts.
 */
export const VOICE_SERVER_BUDGET_MS = 142_000;

/**
 * How a voice model is called:
 *  - `transcription` — a dedicated speech-to-text model, via OpenRouter's
 *    `POST /audio/transcriptions`.
 *  - `chat` — an audio-input chat model, via `POST /chat/completions` with a
 *    strict verbatim-transcription system prompt.
 */
export type VoiceModelKind = "transcription" | "chat";

/** One entry of `GET /api/voice/models`. */
export interface VoiceModelInfo {
  /** OpenRouter slug, e.g. "openai/whisper-large-v3-turbo". */
  id: string;
  /** Human-readable name. */
  name: string;
  kind: VoiceModelKind;
}

/** Response of `GET /api/voice/models`. */
export interface VoiceModelsResponse extends OpenRouterListInfo {
  /** Transcription models first, then chat models; each group sorted by id. */
  models: VoiceModelInfo[];
  /**
   * What a blank setting uses, so the client need not hardcode it: {@link DEFAULT_VOICE_MODEL},
   * or with `list: "key"` another one when the key can't use that.
   */
  defaultModel: string;
}

/** Response of `POST /api/voice/transcribe`. */
export interface TranscribeResponse {
  /** The transcript, trimmed. `""` when no speech was detected. */
  text: string;
  /** The model slug that produced it. */
  model: string;
  /** Wall-clock time spent upstream, in milliseconds. */
  durationMs: number;
  /** Charged cost in USD, when OpenRouter reports it. */
  costUsd?: number;
}

/** `code` values on `/api/voice` error bodies (`{ error, code }`). */
export const VOICE_ERROR_CODES = {
  noAudio: "NO_AUDIO",
  unsupportedAudio: "UNSUPPORTED_AUDIO",
  invalidLanguage: "INVALID_LANGUAGE",
  notConfigured: "OPENROUTER_NOT_CONFIGURED",
  tooLarge: "LIMIT_FILE_SIZE",
  failed: "TRANSCRIPTION_FAILED",
  timeout: "TRANSCRIPTION_TIMEOUT",
  // Either route: a `chatId` that is not a string, or names no chat.
  invalidChatId: "INVALID_CHAT_ID",
  chatNotFound: "CHAT_NOT_FOUND",
  // Either route: the settings file exists but could not be read (503).
  settingsUnreadable: "SETTINGS_UNREADABLE",
  // Either route (400): named API profiles exist, and the request named
  // neither a chat (`chatId`) nor a new chat's engine and profile
  // (`provider` + `apiProfile`), so there is no telling whose OpenRouter
  // credential it may use. A client sends one of them; a stale one gets this.
  apiProfileScopeRequired: "API_PROFILE_SCOPE_REQUIRED",
  // Read aloud (`POST /api/voice/speech`). `notConfigured` is shared.
  noText: "NO_TEXT",
  textTooLong: "TEXT_TOO_LONG",
  modelUnsupported: "READ_ALOUD_MODEL_UNSUPPORTED",
  speechFailed: "SPEECH_FAILED",
  speechTimeout: "SPEECH_TIMEOUT",
} as const;

export type VoiceErrorCode = (typeof VOICE_ERROR_CODES)[keyof typeof VOICE_ERROR_CODES];

/** The message shown wherever voice input is unavailable for want of a key. */
export const VOICE_NOT_CONFIGURED_MESSAGE = "Voice input needs an OpenRouter API key — add one in Settings → API → OpenRouter.";
