/**
 * /api/voice — composer voice input and message read-aloud.
 *
 * `POST /transcribe` takes one 16-bit PCM WAV recording (the browser converts
 * whatever it recorded before uploading, so this only ever sees one validated
 * format) and answers its transcript. `GET /models` lists the models the
 * Settings → API picker offers.
 *
 * `POST /speech` takes one message's speakable text as JSON and answers it
 * read aloud, as mp3 bytes. `GET /speech/models` lists the speech models (and
 * their voices) for the Settings → API read-aloud picker.
 *
 * All sit behind the global `requireAuth`. The transcript is returned, never
 * acted on: nothing here sends, enqueues or otherwise turns dictated words
 * into a message.
 */
import { Router } from "express";
import multer from "multer";
import {
  DEFAULT_READ_ALOUD_MODEL,
  DEFAULT_READ_ALOUD_VOICE,
  DEFAULT_VOICE_MODEL,
  MAX_READ_ALOUD_REQUEST_CHARS,
  MAX_VOICE_UPLOAD_BYTES,
  READ_ALOUD_HEADERS,
  VOICE_ERROR_CODES,
  apiProfileProviderForHarness,
  type ReadAloudModelsResponse,
  type TranscribeResponse,
  type VoiceModelsResponse,
} from "shared";
import { MULTIPART_FIELD_LIMITS, withUploadErrors } from "../utils/multipart-limits.js";
import { modelListScope } from "./model-list-scope.js";
import { getVoiceModelCatalog, getVoiceModelsAsync } from "../services/openrouter-voice-models.js";
import { VoiceNotConfiguredError, VoiceUpstreamError, transcribeAudio } from "../services/voice-transcription.js";
import { getReadAloudModelCatalog, getReadAloudModelsAsync } from "../services/openrouter-speech-models.js";
import {
  ReadAloudNotConfiguredError,
  ReadAloudUnsupportedModelError,
  ReadAloudUpstreamError,
  normalizeSpeechInput,
  synthesizeSpeech,
} from "../services/read-aloud.js";
import { createLogger } from "../utils/logger.js";
import { chatFileService } from "../services/chat-file-service.js";
import { parseChatMetadata } from "../utils/chat-metadata.js";
import { SettingsUnreadableError, apiProfileRefusal, resolveEffectiveSettings, type EffectiveSettings } from "../services/effective-settings.js";
import { isPlainChatId } from "../utils/chat-id.js";
import { apiProfileChanged, parseExpectedApiProfile } from "../services/expected-api-profile.js";
import { hasNamedHarnessProfiles } from "../services/api-profiles.js";

const log = createLogger("voice");

export const voiceRouter = Router();

/**
 * The settings a voice request runs with. A request names whose content it
 * carries, and runs on that chat's settings (so its OpenRouter credential):
 * - `chatId`: an existing chat (the message read aloud, the composer dictated
 *   into). Present but not a plain id, or naming no chat, is refused, never
 *   quietly run on the background scope. The id is checked before the lookup
 *   because the lookup reads `<chatsDir>/<id>.json`: a traversing id would
 *   load (or probe for) any JSON file the daemon can read.
 * - `provider` + `apiProfile`: a chat not created yet (the new-chat composer),
 *   on that engine and profile.
 * A request naming neither runs on the background scope (the active
 * profiles) only while no named harness profile exists. Once one does it is
 * refused (400 API_PROFILE_SCOPE_REQUIRED): a client that doesn't say whose
 * content this is (a tab running an older bundle) fails closed instead of
 * sending a named-profile chat's audio or text to the account-wide key.
 * An unreadable settings file is a 503, never the ambient credentials.
 */
function voiceSettings(
  body: unknown,
): { settings: EffectiveSettings } | { status: 400 | 404 | 409 | 503; error: string; code: string; currentApiProfile?: string } {
  const fields = (body ?? {}) as Record<string, unknown>;
  const raw = fields.chatId;
  try {
    if (raw === undefined || raw === "") {
      const provider = typeof fields.provider === "string" && fields.provider ? fields.provider : undefined;
      const apiProfile = typeof fields.apiProfile === "string" && fields.apiProfile.trim() ? fields.apiProfile : undefined;
      // Only an engine with API profiles names a scope; anything else would
      // resolve with no harness and fall back to the active OpenRouter profile.
      const harness = provider ? apiProfileProviderForHarness(provider) : undefined;
      if (harness && apiProfile) return { settings: resolveEffectiveSettings({ kind: "new-chat", provider, profile: apiProfile }) };
      if (hasNamedHarnessProfiles()) {
        return {
          status: 400,
          error:
            "Named API profiles exist, so voice and read aloud need to know whose content this is: send chatId (an existing chat) or provider and apiProfile (a new chat). Reload the page if this persists.",
          code: VOICE_ERROR_CODES.apiProfileScopeRequired,
        };
      }
      return { settings: resolveEffectiveSettings({ kind: "background", ifUnreadable: "refuse" }) };
    }
    if (!isPlainChatId(raw)) return { status: 400, error: "chatId must be a plain chat id", code: VOICE_ERROR_CODES.invalidChatId };
    const chat = chatFileService.getChat(raw);
    if (!chat) return { status: 404, error: "Chat not found", code: VOICE_ERROR_CODES.chatNotFound };
    const meta = parseChatMetadata(chat.metadata);
    // A tab that believes the chat is on another profile (it was switched
    // elsewhere): refused, so its audio or text never goes to a credential
    // the user didn't expect.
    const expected = parseExpectedApiProfile(fields.expectedApiProfile);
    if ("error" in expected) return { status: 400, error: expected.error, code: "INVALID_EXPECTED_API_PROFILE" };
    const changed = apiProfileChanged(expected.value, meta);
    if (changed) return { status: 409, error: changed.error, code: changed.code, currentApiProfile: changed.currentApiProfile };
    return { settings: resolveEffectiveSettings({ kind: "chat", provider: typeof meta.provider === "string" ? meta.provider : undefined, meta }) };
  } catch (error) {
    // A chat on a deleted or misconfigured profile, or a new chat naming an unknown one: never another profile's credential.
    const refusal = apiProfileRefusal(error);
    if (refusal) return { status: 409, error: refusal.message, code: refusal.code };
    if (error instanceof SettingsUnreadableError) return { status: 503, error: error.message, code: VOICE_ERROR_CODES.settingsUnreadable };
    throw error;
  }
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_VOICE_UPLOAD_BYTES, files: 1, ...MULTIPART_FIELD_LIMITS },
});

const parseAudio = withUploadErrors(upload.single("audio"), {
  tooLarge: `Recording too large; the limit is ${MAX_VOICE_UPLOAD_BYTES / 1024 / 1024}MB (about 5 minutes)`,
  tooMany: { field: "audio", message: "Only one recording per request" },
});

/**
 * Whether `buf` is a RIFF/WAVE file whose `fmt ` chunk declares 16-bit integer
 * PCM. Walks the chunk list rather than assuming `fmt ` sits at byte 12, since
 * a writer may put a `LIST` chunk first.
 */
export function isPcm16Wav(buf: Buffer): boolean {
  if (buf.length < 44 || buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") return false;
  let offset = 12;
  while (offset + 8 <= buf.length) {
    const id = buf.toString("ascii", offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    if (id === "fmt ") {
      if (size < 16 || offset + 8 + 16 > buf.length) return false;
      const audioFormat = buf.readUInt16LE(offset + 8);
      const bitsPerSample = buf.readUInt16LE(offset + 22);
      // 1 = integer PCM; 0xFFFE = WAVE_FORMAT_EXTENSIBLE, whose subformat a
      // 16-bit mono writer only ever sets to PCM.
      return (audioFormat === 1 || audioFormat === 0xfffe) && bitsPerSample === 16;
    }
    // Chunks are word-aligned: an odd size is followed by one pad byte.
    offset += 8 + size + (size % 2);
  }
  return false;
}

voiceRouter.get("/models", async (req, res) => {
  // #swagger.tags = ['Voice']
  // #swagger.summary = 'List voice input models'
  // #swagger.description = 'Models usable for composer voice input: OpenRouter dedicated speech-to-text models (kind "transcription") first, then audio-input chat models (kind "chat"), each sorted by id. OpenRouter routers are excluded. Works without an OpenRouter key; the catalog is public. With apiProfile, only the models that OpenRouter profile's key can use, when that can be determined.'
  /* #swagger.parameters['apiProfile'] = { in: 'query', type: 'string', description: 'An OpenRouter API profile id; blank means the active one. Omit for the public list.' } */
  /* #swagger.responses[200] = { description: "{ models: { id, name, kind }[], defaultModel, list?, listReason? }" } */
  if (req.query.apiProfile !== undefined) {
    const scope = modelListScope("openrouter", req.query.apiProfile);
    if (!("source" in scope)) return res.status(scope.status).json(scope.body);
    const scoped: VoiceModelsResponse = { ...(await getVoiceModelCatalog(scope.source)), defaultModel: DEFAULT_VOICE_MODEL };
    return res.json(scoped);
  }
  const body: VoiceModelsResponse = { models: await getVoiceModelsAsync(), defaultModel: DEFAULT_VOICE_MODEL };
  return res.json(body);
});

voiceRouter.post("/transcribe", parseAudio, async (req, res) => {
  // #swagger.tags = ['Voice']
  // #swagger.summary = 'Transcribe a recording'
  // #swagger.description = 'Transcribes one 16-bit PCM WAV recording (max 12MB, about 5 minutes) with the OpenRouter voice model configured in Settings → API, billed to the account-wide OpenRouter key. Returns the transcript only; it is never sent as a message. Uses multipart/form-data with file field "audio" and an optional ISO-639-1 "language" field (speech-to-text models only).'
  /* #swagger.requestBody = {
    required: true,
    content: {
      "multipart/form-data": {
        schema: {
          type: "object",
          properties: {
            audio: { type: "string", format: "binary" },
            language: { type: "string", example: "en" },
            chatId: { type: "string", description: "The chat this is dictated into: runs on its settings (its API profile's OpenRouter credential). Omit for none." },
            provider: { type: "string", description: "For a chat not created yet: its engine." },
            apiProfile: { type: "string", description: "For a chat not created yet: its API profile." }
          }
        }
      }
    }
  } */
  /* #swagger.responses[200] = { description: "{ text, model, durationMs, costUsd? } — text is empty when no speech was detected" } */
  /* #swagger.responses[400] = { description: "NO_AUDIO, UNSUPPORTED_AUDIO, INVALID_LANGUAGE, INVALID_CHAT_ID, or a refused multipart body" } */
  /* #swagger.responses[503] = { description: "SETTINGS_UNREADABLE — the settings file could not be read; nothing was sent" } */
  /* #swagger.responses[404] = { description: "CHAT_NOT_FOUND — chatId names no chat" } */
  /* #swagger.responses[409] = { description: "OPENROUTER_NOT_CONFIGURED — no OpenRouter API key" } */
  /* #swagger.responses[413] = { description: "LIMIT_FILE_SIZE — recording over 12MB" } */
  /* #swagger.responses[502] = { description: "TRANSCRIPTION_FAILED — OpenRouter refused or failed the request" } */
  /* #swagger.responses[504] = { description: "TRANSCRIPTION_TIMEOUT" } */
  const file = req.file;
  if (!file || file.size === 0) {
    res.status(400).json({ error: "No audio provided", code: VOICE_ERROR_CODES.noAudio });
    return;
  }
  if (!isPcm16Wav(file.buffer)) {
    res.status(400).json({ error: "Audio must be 16-bit PCM WAV", code: VOICE_ERROR_CODES.unsupportedAudio });
    return;
  }
  const rawLanguage: unknown = (req.body as Record<string, unknown> | undefined)?.language;
  let language: string | undefined;
  if (rawLanguage !== undefined && rawLanguage !== "") {
    if (typeof rawLanguage !== "string" || !/^[a-z]{2}$/.test(rawLanguage)) {
      res.status(400).json({ error: "language must be a two-letter ISO-639-1 code", code: VOICE_ERROR_CODES.invalidLanguage });
      return;
    }
    language = rawLanguage;
  }
  const scoped = voiceSettings(req.body);
  if ("status" in scoped) {
    res
      .status(scoped.status)
      .json({ error: scoped.error, code: scoped.code, ...(scoped.currentApiProfile && { currentApiProfile: scoped.currentApiProfile }) });
    return;
  }

  // `res` rather than `req`: a request's "close" fires as soon as its body has
  // been read, which multer has already done. The response closing before it
  // finished is what "the client went away" looks like.
  const controller = new AbortController();
  res.on("close", () => {
    if (!res.writableFinished) controller.abort();
  });

  try {
    const result: TranscribeResponse = await transcribeAudio({ wav: file.buffer, language, signal: controller.signal, settings: scoped.settings });
    res.json(result);
  } catch (err) {
    if (controller.signal.aborted) return; // Nobody left to answer.
    if (err instanceof VoiceNotConfiguredError) {
      res.status(409).json({ error: err.message, code: VOICE_ERROR_CODES.notConfigured });
      return;
    }
    if ((err as { name?: string })?.name === "TimeoutError") {
      res.status(504).json({ error: "Transcription timed out", code: VOICE_ERROR_CODES.timeout });
      return;
    }
    const message = err instanceof VoiceUpstreamError ? err.message : err instanceof Error ? err.message.slice(0, 300) : String(err).slice(0, 300);
    log.warn(`Transcription failed: ${message}`);
    res.status(502).json({ error: `Transcription failed: ${message}`, code: VOICE_ERROR_CODES.failed });
  }
});

/**
 * `value` safe to send as a header: `%` and everything outside printable ASCII
 * percent-encoded as UTF-8, so `decodeURIComponent` restores it exactly. A
 * free-text voice id ("日本語") or a stray CR/LF would otherwise make
 * `res.set` throw — after the audio was already synthesized and billed, and on
 * every cached replay after that. Plain ASCII slugs pass through unchanged.
 */
export function headerSafe(value: string): string {
  return value.replace(/[^\x20-\x24\x26-\x7e]/gu, (ch) => {
    try {
      return encodeURIComponent(ch);
    } catch {
      return "%EF%BF%BD"; // A lone surrogate: U+FFFD.
    }
  });
}

voiceRouter.get("/speech/models", async (req, res) => {
  // #swagger.tags = ['Voice']
  // #swagger.summary = 'List read-aloud models'
  // #swagger.description = 'OpenRouter text-to-speech models for message read-aloud, sorted by id, with their voices (null = free-text voice id), the voice the server sends when none is configured, output formats, whether mp3 is supported (false = PCM only, not supported yet), and per-character pricing where OpenRouter bills by character. Works without an OpenRouter key; the catalog is public. Answers an empty list when the listing cannot be fetched.'
  /* #swagger.responses[200] = { description: "{ models: { id, name, voices, defaultVoice, formats, mp3, pricePerMillionChars? }[], defaultModel, defaultVoice }" } */
  /* #swagger.parameters['apiProfile'] = { in: 'query', type: 'string', description: 'An OpenRouter API profile id (blank means the active one): list only what its key can use, when that can be determined, and add list / listReason. Omit for the public list.' } */
  const defaults = { defaultModel: DEFAULT_READ_ALOUD_MODEL, defaultVoice: DEFAULT_READ_ALOUD_VOICE };
  if (req.query.apiProfile !== undefined) {
    const scope = modelListScope("openrouter", req.query.apiProfile);
    if (!("source" in scope)) return res.status(scope.status).json(scope.body);
    const scoped: ReadAloudModelsResponse = { ...(await getReadAloudModelCatalog(scope.source)), ...defaults };
    return res.json(scoped);
  }
  const body: ReadAloudModelsResponse = { models: await getReadAloudModelsAsync(), ...defaults };
  return res.json(body);
});

voiceRouter.post("/speech", async (req, res) => {
  // #swagger.tags = ['Voice']
  // #swagger.summary = 'Read text aloud'
  // #swagger.description = 'Synthesizes the speakable plain text of one message with the read-aloud model and voice configured in Settings → API, billed to the account-wide OpenRouter key, and answers one mp3 stream. Text over 12,000 characters (after whitespace normalization) is cut at a sentence boundary and flagged with X-Read-Aloud-Truncated: 1. Synthesized chunks are cached in memory, so a replay is free.'
  /* #swagger.requestBody = {
    required: true,
    content: { "application/json": { schema: { type: "object", required: ["text"], properties: { text: { type: "string", example: "Hello there." }, chatId: { type: "string", description: "The chat whose message this is: runs on its settings. Omit for none." } } } } }
  } */
  /* #swagger.responses[200] = { description: "audio/mpeg bytes. Headers: X-Read-Aloud-Model, X-Read-Aloud-Voice (empty when none was sent), X-Read-Aloud-Duration-Ms (when known), X-Read-Aloud-Truncated (1 when capped), X-Read-Aloud-Chunks, X-Read-Aloud-Cache (hit|partial|miss)" } */
  /* #swagger.responses[400] = { description: "NO_TEXT, INVALID_CHAT_ID, or READ_ALOUD_MODEL_UNSUPPORTED for a PCM-only model" } */
  /* #swagger.responses[503] = { description: "SETTINGS_UNREADABLE — the settings file could not be read; nothing was sent" } */
  /* #swagger.responses[404] = { description: "CHAT_NOT_FOUND — chatId names no chat" } */
  /* #swagger.responses[409] = { description: "OPENROUTER_NOT_CONFIGURED — no OpenRouter API key" } */
  /* #swagger.responses[413] = { description: "TEXT_TOO_LONG — text over 100,000 characters" } */
  /* #swagger.responses[502] = { description: "SPEECH_FAILED — OpenRouter refused or failed the request" } */
  /* #swagger.responses[504] = { description: "SPEECH_TIMEOUT" } */
  const raw: unknown = (req.body as Record<string, unknown> | undefined)?.text;
  const noText = () => res.status(400).json({ error: "No text to read aloud", code: VOICE_ERROR_CODES.noText });
  if (typeof raw !== "string") return void noText();
  if (raw.length > MAX_READ_ALOUD_REQUEST_CHARS) {
    res
      .status(413)
      .json({ error: `Text too long; the limit is ${MAX_READ_ALOUD_REQUEST_CHARS.toLocaleString("en-US")} characters`, code: VOICE_ERROR_CODES.textTooLong });
    return;
  }
  if (!normalizeSpeechInput(raw)) return void noText();
  const scoped = voiceSettings(req.body);
  if ("status" in scoped) {
    res
      .status(scoped.status)
      .json({ error: scoped.error, code: scoped.code, ...(scoped.currentApiProfile && { currentApiProfile: scoped.currentApiProfile }) });
    return;
  }

  // The body is already parsed, so the request's own "close" has fired; the
  // response closing before it finished is what "the client went away" is.
  const controller = new AbortController();
  res.on("close", () => {
    if (!res.writableFinished) controller.abort();
  });

  try {
    const result = await synthesizeSpeech({ text: raw, signal: controller.signal, settings: scoped.settings });
    res.set({
      "Content-Type": "audio/mpeg",
      "Content-Length": String(result.audio.length),
      "Cache-Control": "no-store",
      [READ_ALOUD_HEADERS.model]: headerSafe(result.model),
      [READ_ALOUD_HEADERS.voice]: headerSafe(result.voice ?? ""),
      [READ_ALOUD_HEADERS.chunks]: String(result.chunks),
      [READ_ALOUD_HEADERS.cache]: result.cache,
      ...(result.durationMs !== undefined ? { [READ_ALOUD_HEADERS.durationMs]: String(result.durationMs) } : {}),
      ...(result.truncated ? { [READ_ALOUD_HEADERS.truncated]: "1" } : {}),
    });
    res.end(result.audio);
  } catch (err) {
    if (controller.signal.aborted) return; // Nobody left to answer.
    if (err instanceof ReadAloudNotConfiguredError) {
      res.status(409).json({ error: err.message, code: VOICE_ERROR_CODES.notConfigured });
      return;
    }
    if (err instanceof ReadAloudUnsupportedModelError) {
      res.status(400).json({ error: err.message, code: VOICE_ERROR_CODES.modelUnsupported });
      return;
    }
    if ((err as { name?: string })?.name === "TimeoutError") {
      res.status(504).json({ error: "Read aloud timed out", code: VOICE_ERROR_CODES.speechTimeout });
      return;
    }
    const message = err instanceof ReadAloudUpstreamError ? err.message : err instanceof Error ? err.message.slice(0, 300) : String(err).slice(0, 300);
    log.warn(`Read aloud failed: ${message}`);
    res.status(502).json({ error: `Read aloud failed: ${message}`, code: VOICE_ERROR_CODES.speechFailed });
  }
});
