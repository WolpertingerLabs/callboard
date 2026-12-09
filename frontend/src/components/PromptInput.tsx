import { useState, useRef, useCallback, useEffect, useLayoutEffect, useId, type ReactNode } from "react";
import { ArrowUp, Paperclip, Edit, ImageIcon, Menu, Braces, ChevronDown, X } from "lucide-react";
import ImageUpload, { validateAttachmentFiles } from "./ImageUpload";
import SlashCommandAutocomplete, { slashOptionId } from "./SlashCommandAutocomplete";
import KeywordAutocomplete, { keywordOptionId } from "./KeywordAutocomplete";
import { matchSlashCommands } from "../utils/commands";
import SaveKeywordModal from "./SaveKeywordModal";
import CommandChip from "./CommandChip";
import MenuRow, { type MenuItem } from "./MenuRow";
import SendMenu, { isApplePlatform, offeredSendVariants, sendVariantForEnter, SEND_VARIANT_SPECS, type SendVariant, type SendVariants } from "./SendMenu";
import { useIsMobile } from "../hooks/useIsMobile";
import { useLongPress } from "../hooks/useLongPress";
import {
  findKeywordToken,
  matchKeywords,
  dismissalApplies,
  insertKeyword,
  insertTextAt,
  NO_KEYWORD_MATCHES,
  type KeywordDismissal,
  type KeywordMatches,
} from "../utils/keywordTrigger";
import type { Keyword, VoiceScope } from "../api";
import { getBusyHintDismissed, getComposerDraft, saveBusyHintDismissed, saveComposerDraft } from "../utils/localStorage";
import { canAutoFocusTextInput, isEditingElsewhere } from "../utils/autoFocus";
import { escapeIsInScope } from "../utils/escapeScope";
import { isModalOpen } from "../utils/modalOpen";
import { insertDictation } from "../utils/dictation";
import { useVoiceDictation } from "../hooks/useVoiceDictation";
import VoiceInputButton from "./VoiceInputButton";
import VoiceStatus from "./VoiceStatus";

export type PromptMenuItem = MenuItem;
export type { SendVariant, SendVariants, SendVariantState } from "./SendMenu";

/** How long Send is held before the send menu opens (touch). */
const SEND_LONG_PRESS_MS = 450;

/**
 * Fold a chip back into the prompt string the harness expects.
 *
 * The chip is presentation only — what leaves this component is byte-identical
 * to what the composer produced when the command was plain text, so nothing
 * downstream (queue, draft, session) learns that chips exist. Prose typed
 * alongside the chip becomes the command's arguments, which is what makes
 * `/model opus` still expressible.
 */
export function composePrompt(command: string | null, text: string): string {
  const trimmed = text.trim();
  if (!command) return trimmed;
  return trimmed ? `/${command} ${trimmed}` : `/${command}`;
}

/**
 * Inverse of {@link composePrompt}, for values handed in from outside (a draft
 * being reloaded, mostly). Only a leading token that is a *known* command
 * chips; anything else stays literal text, so raw `/whatever` keeps behaving
 * exactly as it did before chips existed.
 */
export function parseLeadingCommand(text: string, commands: string[]): { command: string | null; rest: string } {
  const match = /^\s*\/(\S+)(?:[ \t]+([\s\S]*))?$/.exec(text);
  if (!match || !commands.includes(match[1])) return { command: null, rest: text };
  return { command: match[1], rest: match[2] ?? "" };
}

/**
 * What an external caller may hand {@link Props.onSetValue}'s setter: a whole
 * prompt string, or a function from the composer's current prompt string to the
 * new one.
 *
 * The updater form exists because "set" was the only verb on offer, and callers
 * that meant "put a command in the composer" (a launchpad chip, the commands
 * browser) had no way to express it that did not silently take the user's
 * half-written message with it. They need to *read* before they write, and a
 * getter handed to the parent would go stale on every keystroke — the updater
 * is resolved here, against the live value, at the moment of the call.
 */
export type ComposerValueUpdate = string | ((current: string) => string);

/** What {@link Props.onSnapshotRequest}'s getter reads: the prompt as it would be sent, and the attachments. */
export interface ComposerSnapshot {
  prompt: string;
  /** `files.length`. */
  attachments: number;
  /** The attached files, as they would be sent. A copy: changing it changes nothing in the composer. */
  files: File[];
}

/** Drop the leading `/token` the autocomplete matched on, keeping the rest. */
export function stripLeadingCommandToken(text: string): string {
  const match = /^\s*\/\S*[ \t]?/.exec(text);
  return match ? text.slice(match[0].length) : text;
}

/**
 * A menu row someone chose, and how. The source matters for one thing: a
 * pointer-made highlight is dropped when the pointer leaves the menu, and a
 * keyboard-made one is not.
 */
interface HighlightChoice<T> {
  value: T;
  source: "keys" | "pointer";
}

/**
 * Arrow keys with a modifier are the textarea's: Shift extends the selection,
 * Cmd/Ctrl jump to the start or end, Alt moves by paragraph on macOS.
 */
const hasModifier = (e: React.KeyboardEvent) => e.shiftKey || e.altKey || e.metaKey || e.ctrlKey;

/** The `/` menu's rows while it is closed — one shared array, not a fresh `[]` per render. */
const NO_COMMAND_MATCHES: string[] = [];

interface Props {
  onSend: (prompt: string, images?: File[]) => void;
  disabled: boolean;
  /**
   * Why this composer cannot send right now, if it cannot. Set, Send greys out
   * and Enter does nothing, and the reason is shown under the input — a
   * disabled button carries no tooltip, and a send that silently does nothing
   * reads as broken.
   *
   * Deliberately not `disabled`: that one turns off the textarea, the paperclip
   * and paste-to-attach as well, and the states this covers are ones the user
   * fixes *elsewhere* while their half-written message sits here. Blocking the
   * send while the draft stays editable is the whole point — `handleSend`
   * clears the composer, so an unguarded send that the page then refuses would
   * take the message with it.
   */
  sendBlockedReason?: string;
  /** A button shown with {@link Props.sendBlockedReason} that fixes it (Retry, for a profile listing that failed). */
  sendBlockedAction?: { label: string; onClick: () => void };
  /** Something to know before sending again (a send the daemon refused), shown where a block reason would be. Doesn't block. */
  composerNotice?: string;
  onSaveDraft?: (prompt: string, images?: File[], onSuccess?: () => void) => void;
  slashCommands?: string[];
  commandDescriptions?: Record<string, string>;
  onSetValue?: (setValue: (value: ComposerValueUpdate) => void) => void;
  /** Chat the composer is attached to — the chip popover fetches against it. */
  chatId?: string;
  /**
   * Directory the composer's chat lives in. The chip popover falls back to it
   * when there is no chat yet: on `/chat/new` the id is undefined, and picking
   * a skill there is the single most common way a chip gets created.
   */
  folder?: string;
  /** The space the chat is in (or a new chat is going into): part of the command-body cache key, and sent for a new chat. */
  space?: string;
  /** Per-directory plugin ids the user has switched on, as the listing uses. */
  activePlugins?: string[];
  /**
   * Optional extra entries for the hamburger menu next to the Send button.
   * Used by Chat.tsx to mount the per-chat model/effort picker per the
   * design note: model selection should be toggle-able, not always-visible
   * in the message area. Save-as-draft is a built-in entry (when onSaveDraft
   * is provided); these render below it.
   */
  menuItems?: PromptMenuItem[];
  /**
   * Injectable keywords, fetched once by the page and handed down.
   *
   * A prop rather than a fetch in here: the composer is mounted on every chat
   * and on `/chat/new`, and the list is install-global, so fetching locally
   * would be one request per mount for data that never varies by chat.
   */
  keywords?: Keyword[];
  /**
   * Called with a keyword just created from the composer's "Save as keyword"
   * entry, so the caller can splice it into `keywords` and make it usable
   * immediately rather than on the next page load.
   */
  onKeywordCreated?: (keyword: Keyword) => void;
  /**
   * Registration callback handing out an insert-at-caret function, following
   * the same shape as {@link Props.onSetValue}.
   *
   * The slash-commands modal's Keywords tab inserts through this: it has no
   * `$token` to replace, only a caret. That path is also the mobile path —
   * typing `$` is a keyboard layer away on iOS — so it is not a nicety.
   */
  onInsertAtCaret?: (insert: (text: string) => void) => void;
  /**
   * Registration callback handing out an add-attachments function, same shape
   * as {@link Props.onSetValue}. Opening a saved draft restores its images
   * through this.
   */
  onAddImages?: (add: (files: File[]) => void) => void;
  /**
   * Registration callback handing out a remove-attachments function, same
   * shape as {@link Props.onSetValue}. It removes exactly the given File
   * objects (by identity), so a file attached meanwhile stays — an aside
   * asked from the tray takes the attachments it was sent with.
   */
  onRemoveImages?: (remove: (files: File[]) => void) => void;
  /**
   * Where the unsent text is kept between visits: the chat id, or a fixed key
   * for the new-chat composer. Absent, nothing is persisted.
   *
   * The composer is not remounted when the page moves to another chat, so a
   * change of key is a change of chat: the outgoing text is saved under the
   * old key and the incoming chat's own text — or nothing — replaces it.
   * Text only; attachments are neither saved nor swapped.
   */
  draftKey?: string;
  /**
   * Stop saving to {@link Props.draftKey} for now, without leaving it. What is
   * on screen stays, and the key's stored text is left as it was.
   *
   * Chat.tsx pauses while an opened Staging draft holds the composer — that
   * text is the server draft's, and a local copy would outlive the hold that
   * lets a send retire it — and while a new chat's first send is in flight.
   *
   * What a pause holds is told apart by a baseline: the last whole value
   * handed in through `onSetValue` while paused (the draft being opened).
   * Composed text that is non-empty and differs from it is the user's — a
   * follow-up typed after a send emptied the composer, or an edit to the
   * draft — and belongs to the chat it was typed in. So when the pause ends
   * on the same key, user text stays and is saved, and anything else (the
   * untouched draft, an empty composer) gives way to the chat's stored text.
   * A key change during a pause is still a chat switch: user text is saved
   * under the outgoing key, and the incoming chat's text replaces it.
   *
   * An edited draft saved this way no longer carries the hold, so sending it
   * later leaves the Staging draft in place. That is deliberate: losing the
   * user's edits silently is worse than a draft that has to be deleted by hand.
   */
  draftPaused?: boolean;
  /**
   * Focus the textarea on mount and whenever this changes — Chat.tsx passes the
   * chat being shown, so opening a chat, switching to another or opening the
   * new-chat composer puts the caret in it, at the end of any restored draft.
   *
   * Only where the device has a keyboard ({@link canAutoFocusTextInput}): on a
   * phone, focus raises the on-screen keyboard over the chat. Nor while the
   * user is typing in some other field. Absent, the composer never focuses
   * itself.
   */
  focusKey?: string;
  /**
   * Registration callback handing out a focus-the-composer function, same
   * shape as {@link Props.onSetValue}. Unlike {@link Props.focusKey} it is an
   * explicit user request (the selection toolbar's Ask), so it focuses on a
   * touch device too.
   */
  onFocusRequest?: (focus: (() => void) | null) => void;
  /**
   * Registration callback handing out a READ-ONLY snapshot of what the
   * composer holds — its prompt (command chip included) and how many
   * attachments wait with it — same shape as {@link Props.onSetValue}. For a
   * caller that sends the composer's content somewhere else (Ask as aside):
   * reading it this way leaves the caret, the chip and autocomplete alone.
   * The getter itself is passed (keep it in a ref, not in state).
   */
  onSnapshotRequest?: (snapshot: (() => ComposerSnapshot) | null) => void;
  /**
   * Whether the composer's prompt leads with a slash command: a command chip,
   * or text the caller's {@link Props.isCommandPrompt} recognises. Reported
   * only when it changes, so the caller re-renders on the toggle rather than
   * on every keystroke.
   */
  onCommandLeadChange?: (leads: boolean) => void;
  /** The caller's rule for "this prompt runs a command" — see {@link Props.onCommandLeadChange}. */
  isCommandPrompt?: (prompt: string) => boolean;
  /**
   * Shown above the attachments, inside the composer — the quote tray.
   * Presentation only: what it holds is the caller's to fold into `onSend`.
   */
  accessory?: ReactNode;
  /**
   * The other ways this chat can send the composer's content (Enqueue Send,
   * Send as aside), each enabled or disabled-with-a-reason. An enabled
   * `enqueue` also shows the "Enter interrupts" hint under the composer. Absent or empty, Send is a plain
   * button as it always was: no chevron, no long-press, no right-click menu.
   * A variant left out is not offered; one present but disabled shows its row
   * greyed with `reason` under it.
   */
  sendVariants?: SendVariants;
  /**
   * Send the composer's content one of the {@link Props.sendVariants} ways:
   * the prompt as it would be sent (command chip folded in) and the
   * attachments.
   *
   * Unlike {@link Props.onSend}, the composer clears nothing itself: the
   * handler owns that, because only it learns — after a request — whether the
   * message went and what of it was taken (an older daemon may drop the
   * attachments). Chat's aside and enqueue handlers clear through `onSetValue`
   * and `onRemoveImages`; see `handleAskAside`'s contract. Awaited only so
   * that a second press while one is out sends nothing. The handler reports
   * its own errors.
   */
  onSendVariant?: (variant: SendVariant, prompt: string, files: File[]) => Promise<void>;
  /** A run is going and Send would interrupt it — the send menu says so. */
  sendInterrupts?: boolean;
  /**
   * Voice input. Absent, there is no mic at all (the page has not learned yet
   * whether the server can transcribe — no flash of a button that then turns
   * off). Present, the mic is shown; `available: false` renders it disabled
   * with `reason` as its tooltip (no OpenRouter key). The browser's own limits
   * (plain HTTP, no MediaRecorder) are detected here and win over `reason`.
   *
   * A transcript is only ever inserted at the caret — never sent, enqueued or
   * asked as an aside — and never replaces the selection.
   */
  voiceInput?: { available: boolean; reason?: string };
  /** Which chat dictation is for (its API profile's OpenRouter credential). */
  voiceScope?: VoiceScope;
}

/** How long typing has to pause before the draft is written to storage. */
export const DRAFT_SAVE_DELAY_MS = 300;

export default function PromptInput({
  onSend,
  disabled,
  sendBlockedReason,
  sendBlockedAction,
  composerNotice,
  onSaveDraft,
  slashCommands = [],
  commandDescriptions,
  onSetValue,
  chatId,
  folder,
  space,
  activePlugins,
  menuItems = [],
  keywords = [],
  onKeywordCreated,
  onInsertAtCaret,
  onAddImages,
  onRemoveImages,
  draftKey,
  draftPaused = false,
  focusKey,
  onFocusRequest,
  onSnapshotRequest,
  onCommandLeadChange,
  isCommandPrompt,
  accessory,
  sendVariants,
  onSendVariant,
  sendInterrupts,
  voiceInput,
  voiceScope,
}: Props) {
  // The stored draft, read once for the first render. Later chats load theirs
  // in the `draftKey` effect below. Mounting paused shows nothing of it: the
  // pause is there for a value about to be handed in.
  const [initialDraft] = useState(() => (draftKey && !draftPaused ? getComposerDraft(draftKey) : ""));
  const [value, setValue] = useState(initialDraft);
  /**
   * The key the save effect may write `value` under: `draftKey`, or nothing
   * while paused. Trails the props for one commit on every transition, and
   * that lag is the guard: until the incoming chat's text has been loaded,
   * the save effect sees a mismatch and stays out, rather than writing the
   * outgoing text under the incoming key.
   */
  const [valueKey, setValueKey] = useState(draftPaused ? undefined : draftKey);
  /** The key and pause state the transition effect last settled on. */
  const settledRef = useRef({ key: draftKey, paused: draftPaused });
  /** What a pause is holding that isn't the user's — see {@link Props.draftPaused}. */
  const pauseBaselineRef = useRef<string | null>(draftPaused ? "" : null);
  /**
   * The text last loaded from storage, and under which key — until the first
   * write that differs from it. Saving it straight back would only bump its
   * timestamp, and with it the LRU order, every time a chat is merely viewed.
   */
  const loadedDraftRef = useRef<{ key: string; text: string } | null>(draftKey ? { key: draftKey, text: initialDraft } : null);
  const [images, setImages] = useState<File[]>([]);
  const [dragActive, setDragActive] = useState(false);
  const [focused, setFocused] = useState(false);
  const [autocompleteDismissed, setAutocompleteDismissed] = useState(false);
  /**
   * The `/` menu row the arrow keys (or the pointer) last chose, or null for
   * none. Unlike the keyword menu there is no non-empty default — see
   * `commandHighlight` below.
   *
   * Held by command *name*, not index: `slashCommands` is fetched and can
   * change under an unchanged value, and an index would then silently point
   * at a different command than the one the user chose.
   */
  const [commandHighlightChoice, setCommandHighlightChoice] = useState<HighlightChoice<string> | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  // The one command currently held as a chip. Picking a second replaces it.
  const [activeCommand, setActiveCommand] = useState<string | null>(null);
  const [chipPopoverOpen, setChipPopoverOpen] = useState(false);
  // A value handed in from outside that did not chip. Held because the command
  // list it was matched against may simply not have arrived yet — see below.
  // A restored draft starts here too: it may lead with a command, and the
  // command list is fetched.
  const [unchippedValue, setUnchippedValue] = useState<string | null>(initialDraft || null);
  // Caret offset in the textarea, mirrored into state because the `$keyword`
  // menu is derived at render time and the DOM's selection is not reactive.
  const [caret, setCaret] = useState(initialDraft.length);
  /**
   * The `$token` the user dismissed with Escape, or that an insertion parked
   * the caret inside — see `commitInsertion`.
   *
   * Keyed on the token's *text as well as* its offset, not a bare offset and
   * not a bare boolean. The offset alone is not an identity: offset 0 and "just
   * after the last space" are where a `$` most often lands, so an offset-keyed
   * dismissal quietly applies to every later token starting there and one
   * Escape takes the feature out for the rest of the composer session.
   * {@link dismissalApplies} owns the "is this still that token" rule.
   */
  const [keywordDismissal, setKeywordDismissal] = useState<KeywordDismissal | null>(null);
  /**
   * An explicitly chosen highlight, or null to mean "use the default".
   *
   * The default is the crux of the Enter-key behaviour: index 0 once a query
   * character has been typed, and *nothing* for a bare `$`. See
   * `keywordHighlight` below.
   */
  const [keywordHighlightOverride, setKeywordHighlightOverride] = useState<HighlightChoice<number> | null>(null);
  const [saveKeywordBody, setSaveKeywordBody] = useState<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const isMobile = useIsMobile();
  const fileInputRef = useRef<HTMLInputElement>(null);
  /**
   * Caret to restore once React has committed a programmatic value change.
   *
   * Setting `value` re-renders the textarea and drops the caret at the end, so
   * insertion has to put it back *after* the commit — hence a ref plus the
   * dep-less effect below, rather than a `setSelectionRange` inline.
   */
  const pendingCaretRef = useRef<number | null>(null);
  /**
   * Whether the pending caret restore may also focus the textarea. Off for a
   * dictated transcript on a phone: focusing would raise the on-screen
   * keyboard over the chat the user was just talking to.
   */
  const pendingCaretFocusRef = useRef(true);
  /**
   * The draft key the textarea was last focused under. Its selection is only
   * the user's caret if they have been in it since this chat was loaded;
   * otherwise a dictated transcript goes at the end.
   */
  const focusedKeyRef = useRef<string | undefined | null>(null);
  /**
   * The current value, for callbacks that must stay referentially stable —
   * `insertAtCaret` is handed to the parent, and re-registering it on every
   * keystroke would push a re-render up the tree per character typed.
   *
   * Synced in an effect rather than assigned during render: a ref written
   * mid-render is a mutation the React compiler cannot reason about, and it
   * bails out of optimizing this whole component when it sees one. The lag is
   * immaterial here — `insertAtCaret` is only ever called from a modal the user
   * had to open first, which is many commits later.
   */
  const valueRef = useRef(value);
  /**
   * Companion to `valueRef`, for the same reason and with the same lag: the
   * chip is half of what the outside world sees as "the composer's value", and
   * an updater handed to `applyExternalValue` has to be resolved against both.
   */
  const activeCommandRef = useRef(activeCommand);
  useEffect(() => {
    valueRef.current = value;
    activeCommandRef.current = activeCommand;
  }, [value, activeCommand]);

  /**
   * Set the chip, and close any popover belonging to the chip being replaced.
   *
   * `chipPopoverOpen` is reported *by* the chip, so a chip that goes away while
   * its popover is open (replaced from an external setValue, unmounted on a
   * route change) never gets to report the close, and the stale `true` would
   * silently disable Backspace-deletes-chip for the rest of the session.
   */
  const changeActiveCommand = useCallback((next: string | null) => {
    setActiveCommand(next);
    setChipPopoverOpen(false);
  }, []);

  /**
   * The composer's value as the rest of the app sets it — a whole prompt
   * string, which may lead with a command. Splitting it here is what makes a
   * saved draft come back as the chip it was sent as, rather than as text.
   *
   * Also accepts an updater, so a caller can write a value derived from the one
   * already here instead of over it. See {@link ComposerValueUpdate}.
   */
  const applyExternalValue = useCallback(
    (update: ComposerValueUpdate) => {
      // Resolved from the refs rather than from `value`/`activeCommand`, which
      // would make this callback change identity every keystroke and push a
      // re-render up the tree per character — see `valueRef`. The refs lag by a
      // commit, and every caller of the updater form is a click, which is many
      // commits after the last one.
      const next = typeof update === "function" ? update(composePrompt(activeCommandRef.current, valueRef.current)) : update;
      const { command, rest } = parseLeadingCommand(next, slashCommands);
      // A whole value handed in while paused is what the pause holds (an
      // opened draft). The updater form is a click building on what is
      // already here, so it does not move the baseline.
      if (typeof update === "string" && pauseBaselineRef.current !== null) pauseBaselineRef.current = composePrompt(command, rest);
      changeActiveCommand(command);
      setValue(rest);
      // The caret mirror has to move with the value it mirrors. Left behind, it
      // points into the string that used to be here, and the keyword menu — which
      // is derived from (value, caret) at render time — opens on a `$` the user
      // never typed and can then swallow the Enter meant to send the restored
      // draft. Every caller today either fires on a fresh composer or shrinks the
      // value below the stale offset, so nothing reaches that; nothing enforces
      // it either, which is the whole reason to just keep the two in step.
      setCaret(rest.length);
      setAutocompleteDismissed(false);
      setCommandHighlightChoice(null);
      // Nothing matched — but `slashCommands` is fetched, and the app restores
      // a router draft on the render right after it hands out this setter, so
      // "no match" here usually means "the list is still in flight" rather than
      // "not a command". Keep the string so a later list can still chip it.
      setUnchippedValue(command ? null : next);
    },
    [slashCommands, changeActiveCommand],
  );

  /**
   * Second look at a value that arrived before the command list did.
   *
   * Only while the textarea still holds exactly what was put there: once the
   * user has typed, the string is theirs and re-chipping it under them would be
   * the composer editing their message.
   */
  useEffect(() => {
    if (unchippedValue === null || value !== unchippedValue) return;
    const { command, rest } = parseLeadingCommand(unchippedValue, slashCommands);
    if (!command) return;
    changeActiveCommand(command);
    setValue(rest);
    // Third site that rewrites `value` behind the textarea, and the caret
    // mirror moves with it here for the same reason as in `applyExternalValue`.
    // This one only ever shrinks the string, so a stale caret would land out of
    // range and `findKeywordToken` would refuse it — safe by accident, which is
    // not a property worth relying on twice.
    setCaret(rest.length);
    setUnchippedValue(null);
  }, [unchippedValue, value, slashCommands, changeActiveCommand]);

  useEffect(() => {
    if (onSetValue) {
      // Wrap in arrow function because setState interprets functions as updaters
      // When passing a function to setState, React calls it - so we return the function we want to store
      onSetValue(() => applyExternalValue);
    }
  }, [onSetValue, applyExternalValue]);

  /** Empty the text side of the composer — prose, chip, and the menus' state over them. */
  const clearText = useCallback(() => {
    setValue("");
    setUnchippedValue(null);
    changeActiveCommand(null);
    setCaret(0);
    setKeywordDismissal(null);
    setKeywordHighlightOverride(null);
    setCommandHighlightChoice(null);
    if (textareaRef.current) {
      textareaRef.current.style.height = "auto";
    }
  }, [changeActiveCommand]);

  const clearComposer = useCallback(() => {
    clearText();
    setImages([]);
  }, [clearText]);

  /**
   * The draft write waiting out its debounce. It carries its own key, so it
   * lands on the chat it was typed in whenever it fires.
   */
  const pendingDraftRef = useRef<{ key: string; text: string; timer: ReturnType<typeof setTimeout> } | null>(null);
  const flushDraft = useCallback(() => {
    const pending = pendingDraftRef.current;
    if (!pending) return;
    clearTimeout(pending.timer);
    pendingDraftRef.current = null;
    saveComposerDraft(pending.key, pending.text);
  }, []);

  /**
   * Save the composer's text under its chat, as the prompt string a send would
   * produce — so a chip comes back as a chip, through the same parse a server
   * draft takes. Empty removes the entry at once rather than after the
   * debounce: that is the send, and a reload right after it must not bring the
   * message back.
   */
  useEffect(() => {
    if (!draftKey || draftPaused || valueKey !== draftKey) return;
    const text = composePrompt(activeCommand, value);
    if (pendingDraftRef.current?.key !== draftKey) flushDraft();
    else clearTimeout(pendingDraftRef.current.timer);
    const loaded = loadedDraftRef.current;
    if (loaded?.key === draftKey && loaded.text === text) {
      pendingDraftRef.current = null;
      return;
    }
    loadedDraftRef.current = null;
    if (!text) {
      pendingDraftRef.current = null;
      saveComposerDraft(draftKey, "");
      return;
    }
    pendingDraftRef.current = { key: draftKey, text, timer: setTimeout(flushDraft, DRAFT_SAVE_DELAY_MS) };
  }, [value, activeCommand, draftKey, draftPaused, valueKey, flushDraft]);

  // The debounce must not cost the last keystrokes before a reload, a closed
  // tab, a backgrounded phone, or the composer unmounting.
  useEffect(() => {
    const onHidden = () => {
      if (document.visibilityState === "hidden") flushDraft();
    };
    window.addEventListener("pagehide", flushDraft);
    document.addEventListener("visibilitychange", onHidden);
    return () => {
      window.removeEventListener("pagehide", flushDraft);
      document.removeEventListener("visibilitychange", onHidden);
      flushDraft();
    };
  }, [flushDraft]);

  /**
   * Bring `key`'s stored text into the composer, replacing what is there. The
   * pause baseline follows it: loaded text is the chat's own, not the user's
   * new typing.
   */
  const loadDraft = useCallback(
    (key: string, paused: boolean) => {
      clearText();
      setAutocompleteDismissed(false);
      const stored = getComposerDraft(key);
      loadedDraftRef.current = { key, text: stored };
      pauseBaselineRef.current = paused ? stored : null;
      if (stored) applyExternalValue(stored);
      setValueKey(paused ? undefined : key);
    },
    [clearText, applyExternalValue],
  );

  /**
   * Key and pause transitions — a layout effect, so the outgoing text is
   * never painted under the incoming chat.
   *
   * - Another chat: put the outgoing text away and bring the incoming chat's
   *   back. The flush comes first, so A → B → A inside the debounce reads back
   *   what was typed in A rather than the write before it. Out of a pause,
   *   "the outgoing text" is only the user's part of it.
   * - Pausing: settle the key with what is on screen right now (the send that
   *   pauses a new chat has just emptied it), then hold.
   * - Resuming: see {@link Props.draftPaused}.
   */
  useLayoutEffect(() => {
    const prev = settledRef.current;
    if (prev.key === draftKey && prev.paused === draftPaused) return;
    settledRef.current = { key: draftKey, paused: draftPaused };
    const composed = composePrompt(activeCommand, value);
    const baseline = pauseBaselineRef.current;
    const userText = prev.paused && composed !== "" && composed !== baseline;

    if (prev.key !== draftKey) {
      if (!prev.paused) flushDraft();
      else if (userText && prev.key) saveComposerDraft(prev.key, composed);
      if (draftKey) loadDraft(draftKey, draftPaused);
      else {
        clearText();
        loadedDraftRef.current = null;
        pauseBaselineRef.current = draftPaused ? "" : null;
        setValueKey(undefined);
      }
      return;
    }
    if (draftPaused) {
      flushDraft();
      const loaded = loadedDraftRef.current;
      if (draftKey && !(loaded?.key === draftKey && loaded.text === composed)) saveComposerDraft(draftKey, composed);
      loadedDraftRef.current = draftKey ? { key: draftKey, text: composed } : null;
      pauseBaselineRef.current = composed;
      setValueKey(undefined);
      return;
    }
    pauseBaselineRef.current = null;
    if (!draftKey) return;
    if (userText) {
      // Keep it, and let the save effect write it under the key.
      loadedDraftRef.current = null;
      setValueKey(draftKey);
    } else loadDraft(draftKey, false);
  }, [draftKey, draftPaused, value, activeCommand, flushDraft, clearText, loadDraft]);

  // Size the textarea to a draft that was loaded rather than typed — the same
  // autosize `handleInput` does on input, which a programmatic value skips.
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el || !el.value) return;
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, 120) + "px";
  }, [valueKey]);

  /** The {@link Props.focusKey} already acted on, so each one focuses once. */
  const autoFocusedKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (focusKey === undefined || autoFocusedKeyRef.current === focusKey) return;
    // Wait out the commit that still shows the outgoing chat's text, so the
    // caret lands at the end of the incoming chat's draft. While paused there
    // is nothing to wait for: the composer may still be empty (a Staging draft
    // opened through router state), and the value handed in places its own
    // caret when `applyExternalValue` lands it.
    if (!draftPaused && valueKey !== draftKey) return;
    // Marked handled before the checks below on purpose: a declined focus
    // (disabled, touch device, typing elsewhere) is this key's answer, so the
    // same chat becoming enabled later must not grab focus.
    autoFocusedKeyRef.current = focusKey;
    const el = textareaRef.current;
    if (!el || el.disabled || !canAutoFocusTextInput() || isEditingElsewhere(el)) return;
    // The page lays out its own scroll position; focus must not move it.
    el.focus({ preventScroll: true });
    const end = el.value.length;
    el.setSelectionRange(end, end);
    setCaret(end);
  }, [focusKey, draftKey, draftPaused, valueKey]);

  const handleSend = useCallback(async () => {
    const prompt = composePrompt(activeCommand, value);
    if ((!prompt && images.length === 0) || disabled || sendBlockedReason) return;

    // Send message with images
    onSend(prompt, images.length > 0 ? images : undefined);

    // Clear input and images
    clearComposer();
    setAutocompleteDismissed(false);
  }, [value, activeCommand, images, disabled, sendBlockedReason, onSend, clearComposer]);

  /** A variant send is out: a second (a double click, Enter held) sends nothing. */
  const variantSendingRef = useRef(false);

  /**
   * Send the composer's content one of the {@link Props.sendVariants} ways,
   * leaving the composer to the handler — see {@link Props.onSendVariant}.
   */
  const handleSendVariant = useCallback(
    async (variant: SendVariant) => {
      if (!onSendVariant || !sendVariants?.[variant]?.enabled || variantSendingRef.current) return;
      const prompt = composePrompt(activeCommand, value);
      if ((!prompt && images.length === 0) || disabled || sendBlockedReason) return;
      variantSendingRef.current = true;
      try {
        await onSendVariant(variant, prompt, [...images]);
      } catch {
        // The handler reports its own errors; this only releases the guard.
      } finally {
        variantSendingRef.current = false;
      }
    },
    [onSendVariant, sendVariants, activeCommand, value, images, disabled, sendBlockedReason],
  );

  /** The send menu, while open, and whether a long press opened it (see SendMenu's backdrop grace). */
  const [sendMenu, setSendMenu] = useState<{ openedByTouch: boolean; initialFocus?: "item" | "menu" } | null>(null);
  const hasSendMenu = offeredSendVariants(sendVariants).length > 0;
  const sendPress = useLongPress({
    onLongPress: () => {
      if (!hasSendMenu || disabled) return;
      navigator.vibrate?.(10);
      setSendMenu({ openedByTouch: true });
    },
    delayMs: SEND_LONG_PRESS_MS,
  });

  const handleKeyDown = (e: React.KeyboardEvent) => {
    // Keystrokes that belong to an IME composition (picking a candidate,
    // committing a kana run) are the IME's, not ours: they must never drive a
    // menu or send. 229 is what Safari reports for them instead of the flag.
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;

    if (showAutocomplete && e.key === "Escape") {
      e.preventDefault();
      setAutocompleteDismissed(true);
      setCommandHighlightChoice(null);
      return;
    }

    // ── Slash-command menu ──────────────────────────────────────────────
    // Gated on there being rows on screen, not just on `showAutocomplete`:
    // a `/`-led value whose text matches no command shows no menu, and the
    // arrows there have to keep moving the caret through a multi-line message.
    if (commandMenuOpen) {
      if ((e.key === "ArrowDown" || e.key === "ArrowUp") && !hasModifier(e)) {
        e.preventDefault();
        const step = e.key === "ArrowDown" ? 1 : -1;
        // From "nothing highlighted", ArrowDown lands on the first row and
        // ArrowUp on the last, as in the keyword menu.
        const from = commandHighlight < 0 ? (step === 1 ? -1 : 0) : commandHighlight;
        setCommandHighlightChoice({ value: commandMatches[(from + step + commandMatches.length) % commandMatches.length], source: "keys" });
        return;
      }
      // Forward Tab and Enter pick the highlighted row. With nothing
      // highlighted, Tab falls through unprevented (focus moves on) and Enter
      // falls through to the dismiss-without-sending branch at the bottom.
      if ((e.key === "Tab" || e.key === "Enter") && !e.shiftKey && commandHighlight >= 0) {
        e.preventDefault();
        handleCommandSelect(commandMatches[commandHighlight]);
        return;
      }
    }

    // ── Keyword menu ────────────────────────────────────────────────────
    // Only reachable when the slash autocomplete is closed — `keywordMenuOpen`
    // is false whenever `showAutocomplete` is true, so slash always wins.
    if (keywordMenuOpen && activeKeywordToken) {
      if (e.key === "Escape") {
        e.preventDefault();
        setKeywordDismissal({ start: activeKeywordToken.start, query: activeKeywordToken.query });
        setKeywordHighlightOverride(null);
        return;
      }
      if ((e.key === "ArrowDown" || e.key === "ArrowUp") && !hasModifier(e)) {
        e.preventDefault();
        const step = e.key === "ArrowDown" ? 1 : -1;
        // From "nothing highlighted", ArrowDown lands on the first row and
        // ArrowUp on the last — and either way a highlight now exists, so the
        // next Enter inserts instead of dismissing.
        const from = keywordHighlight < 0 ? (step === 1 ? -1 : 0) : keywordHighlight;
        setKeywordHighlightOverride({ value: (from + step + keywordMatches.length) % keywordMatches.length, source: "keys" });
        return;
      }
      // Forward Tab completes the highlighted row, on the same condition as
      // Enter and for the same reason: with no query typed there is no
      // expressed intent and "the top match" is just whatever sorts first.
      //
      // Everything else about Tab falls through *unprevented* — Shift+Tab
      // always, and forward Tab with nothing highlighted. A menu that eats both
      // Tab directions leaves a keyboard-only user unable to move focus in
      // either direction for as long as any `$token` is live, with only Escape
      // to escape on.
      if (e.key === "Tab" && !e.shiftKey && keywordHighlight >= 0) {
        e.preventDefault();
        selectKeyword(keywordMatches[keywordHighlight]);
        return;
      }
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        if (keywordHighlight >= 0) {
          selectKeyword(keywordMatches[keywordHighlight]);
        } else {
          // Nothing highlighted: dismiss, and deliberately do *not* send. Same
          // shape as the slash autocomplete's Enter — one keystroke closes the
          // menu, the next one sends.
          setKeywordDismissal({ start: activeKeywordToken.start, query: activeKeywordToken.query });
        }
        return;
      }
    }

    // Backspace at the very start of the prose deletes the chip, the way it
    // would delete the character that used to sit there.
    if (e.key === "Backspace" && activeCommand && !chipPopoverOpen) {
      const el = e.currentTarget as HTMLTextAreaElement;
      if (el.selectionStart === 0 && el.selectionEnd === 0) {
        e.preventDefault();
        changeActiveCommand(null);
        return;
      }
    }

    // A send variant's shortcut (⌥/Alt+Enter to enqueue, ⌘/Ctrl+Shift+Enter
    // for aside). One not offered right now is a plain Enter. Shift+Enter
    // alone matches none of them and stays a newline. An open menu still
    // owns Enter: this one dismisses it, as a plain Enter with nothing
    // highlighted does, and sends nothing. A variant offered but unusable
    // right now does what its state's (else its spec's) `whenUnavailable` says: open the send
    // menu, where its row says why (focus on the menu, not on a row — see
    // SendMenu's `initialFocus`), or fall back to a plain Send.
    if (e.key === "Enter") {
      const variant = sendVariantForEnter(e, sendVariants);
      if (variant) {
        e.preventDefault();
        if (showAutocomplete) setAutocompleteDismissed(true);
        else if (keywordMenuOpen && activeKeywordToken) setKeywordDismissal({ start: activeKeywordToken.start, query: activeKeywordToken.query });
        else if (sendVariants?.[variant]?.enabled) void handleSendVariant(variant);
        else if ((sendVariants?.[variant]?.whenUnavailable ?? SEND_VARIANT_SPECS[variant].whenUnavailable) === "send") handleSend();
        else if (canSend) setSendMenu({ openedByTouch: false, initialFocus: "menu" });
        return;
      }
    }

    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      if (showAutocomplete) {
        setAutocompleteDismissed(true);
      } else {
        handleSend();
      }
    }
  };

  const handleInput = () => {
    const el = textareaRef.current;
    if (el) {
      el.style.height = "auto";
      el.style.height = Math.min(el.scrollHeight, 120) + "px";
    }
  };

  const handleSaveDraft = useCallback(() => {
    const prompt = composePrompt(activeCommand, value);
    if (!onSaveDraft || !prompt || disabled) return;

    onSaveDraft(prompt, images.length > 0 ? images : undefined, clearComposer);
  }, [value, activeCommand, images, disabled, onSaveDraft, clearComposer]);

  // Drag-and-drop handlers for the textarea area
  const handleDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      setDragActive(false);

      if (disabled) return;

      const files = e.dataTransfer.files;
      if (files) {
        const validFiles = validateAttachmentFiles(files);
        if (validFiles.length > 0) {
          setImages((prev) => [...prev, ...validFiles]);
        }
      }
    },
    [disabled],
  );

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
  }, []);

  const handleDragEnter = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      if (!disabled) {
        setDragActive(true);
      }
    },
    [disabled],
  );

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    // Only hide drag state if leaving the component entirely
    if (!e.currentTarget.contains(e.relatedTarget as Node)) {
      setDragActive(false);
    }
  }, []);

  const handleFileInput = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files) {
      const validFiles = validateAttachmentFiles(e.target.files);
      if (validFiles.length > 0) {
        setImages((prev) => [...prev, ...validFiles]);
      }
    }
    // Reset input so re-selecting the same file works
    e.target.value = "";
  }, []);

  const openFilePicker = useCallback(() => {
    if (!disabled) {
      fileInputRef.current?.click();
    }
  }, [disabled]);

  // Derive autocomplete visibility from value (no effect needed)
  const showAutocomplete = !autocompleteDismissed && value.trim().startsWith("/") && slashCommands.length > 0;
  const commandMatches = showAutocomplete ? matchSlashCommands(slashCommands, value) : NO_COMMAND_MATCHES;
  const commandMenuOpen = commandMatches.length > 0;

  /**
   * Which `/` row Enter and Tab act on, or -1 for none.
   *
   * Nothing is highlighted until the user arrows or points at a row — not even
   * once a query is typed, which is where this differs from the keyword menu.
   * Enter on the `/` menu has always meant "dismiss" (the next Enter sends the
   * text verbatim), and a top-row default would turn a fully typed `/compact`
   * + Enter into picking whatever sorts first instead. Choosing a row is the
   * opt-in; the reset on every edit is what keeps a highlight from outliving
   * the list it was chosen from.
   */
  const commandHighlight = commandHighlightChoice ? commandMatches.indexOf(commandHighlightChoice.value) : -1;
  const commandListboxId = useId();
  const keywordListboxId = useId();

  /**
   * The `$name` token the caret is inside, or null.
   *
   * Suppressed outright while the slash-command autocomplete is up: slash wins,
   * and the two menus are never both on screen. (A composer whose value starts
   * with `/` is a command, and `$` inside its arguments can wait.)
   *
   * Derived plainly rather than through `useMemo`, like `showAutocomplete`
   * above: a backwards scan of one token and a filter over a short list are
   * cheaper than the bookkeeping, and hand-memoizing them made the React
   * compiler bail out of optimizing the whole component.
   */
  const rawKeywordToken = showAutocomplete || keywords.length === 0 ? null : findKeywordToken(value, caret);
  const activeKeywordToken = dismissalApplies(keywordDismissal, rawKeywordToken) ? null : rawKeywordToken;

  // One call, both facts: the rows to render and how many the cap left out, so
  // the menu header can say "10 of 40" rather than presenting a truncated list
  // as the whole of it. Counting in a second pass here reads more simply but
  // makes the React compiler bail out of optimizing the entire component.
  const { matches: keywordMatches, total: keywordMatchTotal } = activeKeywordToken
    ? matchKeywords(keywords, activeKeywordToken.query)
    : (NO_KEYWORD_MATCHES as KeywordMatches<Keyword>);

  /**
   * Which row Enter and Tab act on, or -1 for none.
   *
   * A bare `$` highlights nothing on purpose. The failure this prevents is the
   * expensive one: a menu that pops up on a stray `$` and then swallows the
   * Enter the user meant as "send". With no highlight there is nothing to
   * insert, so Enter falls through to the same dismiss-without-sending branch
   * the slash autocomplete already uses — one keystroke lost, not a message
   * mangled. Typing a query character, or pressing an arrow, opts in.
   */
  const keywordHighlight = (() => {
    if (keywordMatches.length === 0) return -1;
    const fallback = activeKeywordToken?.query ? 0 : -1;
    const raw = keywordHighlightOverride?.value ?? fallback;
    if (raw < 0) return -1;
    return Math.min(raw, keywordMatches.length - 1);
  })();

  const keywordMenuOpen = keywordMatches.length > 0;

  /**
   * Track the caret so the menu can be derived from it.
   *
   * A plain function, not a `useCallback`: it has to read the token derived
   * this render, and hand-memoizing over that made the React compiler bail out
   * of optimizing the component (same trade-off as `selectKeyword` below).
   *
   * Only for caret *moves* — clicks, arrows, selection changes. `onChange` does
   * its own bookkeeping, because the value it has to reason about is the new
   * one and this closure still holds the old.
   */
  const syncCaret = (el: HTMLTextAreaElement) => {
    const next = el.selectionStart ?? 0;
    setCaret(next);
    // An explicit highlight belongs to the match list it was made against, and
    // moving to a different token produces a different list. `onChange` already
    // resets on typing; this is the other way the list can change under it.
    const movedTo = findKeywordToken(value, next);
    if ((movedTo?.start ?? null) !== (rawKeywordToken?.start ?? null)) {
      setKeywordHighlightOverride(null);
    }
  };

  /**
   * Commit a programmatic value change and park the caret after the new text.
   *
   * Shared by both insertion paths — the `$token` replacement and the modal's
   * insert-at-caret — because both have the same three obligations: keep focus
   * in the textarea, put the caret where the user's next keystroke belongs, and
   * re-run the autosize so the box grows to fit a multi-line snippet.
   */
  const commitInsertion = useCallback((next: string, nextCaret: number) => {
    setValue(next);
    setCaret(nextCaret);
    pendingCaretRef.current = nextCaret;
    /**
     * Dismiss whatever token the caret has just landed *in*, rather than
     * clearing the dismissal outright.
     *
     * The caret parks at the end of the body just pasted, so a body whose tail
     * is a valid `$token` — `"please do $review"` — drops the caret inside one.
     * Clearing here re-opened the menu on text the user never typed, and since
     * the re-derived token has a non-empty query the highlight defaults to row
     * 0, so the very next Enter *expanded* it instead of sending: recursive
     * expansion by accident, and a message silently rewritten. It is the exact
     * failure the `keywordHighlight === -1` rule exists to prevent, arriving by
     * the one route that rule does not cover.
     *
     * Usually there is no token here and this is a plain `null`, which is what
     * the old code assumed unconditionally.
     *
     * Note the tail can also be a *bare* `$` — `"the price is $"` — which parks
     * an empty-query dismissal here without the user having dismissed anything.
     * That is why {@link dismissalApplies} treats the empty query as "still
     * bare" rather than as a prefix: as a prefix it would match every token
     * that ever starts at this offset and kill the trigger there for good.
     */
    const landedIn = findKeywordToken(next, nextCaret);
    setKeywordDismissal(landedIn ? { start: landedIn.start, query: landedIn.query } : null);
    setKeywordHighlightOverride(null);
    // Typed-or-inserted text is the user's; a late command list must not chip it.
    setUnchippedValue(null);
  }, []);

  // A plain function, not a `useCallback`: it closes over the token derived
  // this render and is only ever passed to the menu, which re-renders with it
  // anyway. Memoizing it bought nothing and cost the compiler its optimization.
  const selectKeyword = (keyword: Keyword) => {
    if (!activeKeywordToken) return;
    const { value: next, caret: nextCaret } = insertKeyword(value, activeKeywordToken, keyword.body);
    commitInsertion(next, nextCaret);
  };

  /**
   * Insert text wherever the caret is, replacing any selection.
   *
   * Referentially stable (reads `valueRef`), because it is handed to the parent
   * through `onInsertAtCaret` and re-registering it per keystroke would push a
   * re-render up the tree on every character typed.
   */
  const insertAtCaret = useCallback(
    (text: string) => {
      const el = textareaRef.current;
      const current = valueRef.current;
      const start = el?.selectionStart ?? current.length;
      const end = el?.selectionEnd ?? current.length;
      const { value: next, caret: nextCaret } = insertTextAt(current, start, end, text);
      commitInsertion(next, nextCaret);
    },
    [commitInsertion],
  );

  /**
   * Put a dictated transcript into the composer: at the caret, or after the
   * selection (never over it — see {@link insertDictation}), or at the end if
   * the user has not been in the textarea since this chat loaded. That is all
   * it does: no send of any kind follows.
   *
   * A plain function reading the live `value`: the dictation hook keeps the
   * latest one in a ref and calls it seconds after the click, by which time
   * the user may have typed more.
   */
  const insertTranscript = (text: string) => {
    const el = textareaRef.current;
    const useSelection = !!el && focusedKeyRef.current === draftKey;
    const start = useSelection ? (el.selectionStart ?? value.length) : value.length;
    const end = useSelection ? (el.selectionEnd ?? start) : value.length;
    const { value: next, caret: nextCaret } = insertDictation(value, start, end, text);
    if (next === value) return;
    pendingCaretFocusRef.current = !isMobile;
    commitInsertion(next, nextCaret);
  };

  const dictation = useVoiceDictation({
    available: !!voiceInput?.available && !disabled,
    reason: voiceInput?.reason,
    resetKey: draftKey,
    scope: voiceScope,
    onTranscript: insertTranscript,
  });

  useEffect(() => {
    // Wrapped in an arrow for the same reason `onSetValue` is: the parent holds
    // this in a `useState`, which would otherwise call it as an updater.
    onInsertAtCaret?.(() => insertAtCaret);
  }, [onInsertAtCaret, insertAtCaret]);

  useEffect(() => {
    if (!onFocusRequest) return;
    // Arrow-wrapped like the registrations around it.
    onFocusRequest(() => () => {
      const el = textareaRef.current;
      if (!el || el.disabled) return;
      el.focus({ preventScroll: true });
      const end = el.value.length;
      el.setSelectionRange(end, end);
      setCaret(end);
    });
    return () => onFocusRequest(null);
  }, [onFocusRequest]);

  // Read through refs at call time, so the getter registers once and is never
  // stale. Handed over as is (not arrow-wrapped): the caller keeps it in a ref.
  const imagesRef = useRef(images);
  useEffect(() => {
    imagesRef.current = images;
  }, [images]);
  const commandLeadRef = useRef<boolean | null>(null);
  useEffect(() => {
    if (!onCommandLeadChange) return;
    const leads = activeCommand !== null || (isCommandPrompt?.(value) ?? false);
    if (leads === commandLeadRef.current) return;
    commandLeadRef.current = leads;
    onCommandLeadChange(leads);
  }, [activeCommand, value, isCommandPrompt, onCommandLeadChange]);

  useEffect(() => {
    if (!onSnapshotRequest) return;
    onSnapshotRequest(() => ({
      prompt: composePrompt(activeCommandRef.current, valueRef.current),
      attachments: imagesRef.current.length,
      files: [...imagesRef.current],
    }));
    return () => onSnapshotRequest(null);
  }, [onSnapshotRequest]);

  useEffect(() => {
    // Arrow-wrapped like the two registrations above. `setImages` is stable, so
    // this registers once.
    onAddImages?.(() => (files: File[]) => setImages((prev) => [...prev, ...files]));
  }, [onAddImages]);

  useEffect(() => {
    onRemoveImages?.(() => (files: File[]) => {
      if (files.length === 0) return;
      const gone = new Set(files);
      setImages((prev) => (prev.some((file) => gone.has(file)) ? prev.filter((file) => !gone.has(file)) : prev));
    });
  }, [onRemoveImages]);

  /**
   * Restore the caret after a programmatic value change lands in the DOM.
   *
   * No dependency array on purpose: this has to run after *whichever* render
   * commits the new value, and it costs one null check on the renders where
   * nothing is pending.
   */
  useEffect(() => {
    const target = pendingCaretRef.current;
    if (target === null) return;
    pendingCaretRef.current = null;
    const focus = pendingCaretFocusRef.current;
    pendingCaretFocusRef.current = true;
    const el = textareaRef.current;
    if (!el) return;
    if (focus) el.focus();
    el.setSelectionRange(target, target);
    handleInput();
  });

  const handleCommandSelect = useCallback(
    (command: string) => {
      // Only the token the autocomplete matched on leaves the textarea — anything
      // typed after it was the user's prose and stays theirs.
      //
      // `valueRef` rather than a `setValue` updater, because the caret mirror
      // has to be moved in the same breath and that needs the resulting string.
      // The ref lags by a commit, and a click is always at least a commit after
      // the keystroke that produced the value it is reading.
      const rest = stripLeadingCommandToken(valueRef.current);
      changeActiveCommand(command);
      setUnchippedValue(null);
      setValue(rest);
      setCaret(rest.length);
      setAutocompleteDismissed(true);
      setCommandHighlightChoice(null);
      textareaRef.current?.focus();
    },
    [changeActiveCommand],
  );

  // A chip alone is sendable: /compact and /clear take no argument.
  const canSend = (value.trim() || activeCommand || images.length > 0) && !disabled && !sendBlockedReason;
  // "Enter interrupts · ⌥Enter enqueues": only while there is a run to wait for
  // and something typed that Enter would send into it. Keyboards only.
  const [busyHintDismissed, setBusyHintDismissed] = useState(getBusyHintDismissed);
  const showBusyHint = !isMobile && !busyHintDismissed && !!sendVariants?.enqueue?.enabled && !!canSend && !!(value.trim() || activeCommand);

  const menuHasActiveItem = menuItems.some((item) => item.active);
  // Room on the right of the field for its icons: the paperclip, and the mic
  // left of it (8 + 24 + 4 + 24 + 8).
  const fieldRightPad = voiceInput ? 68 : 40;
  const composerRootRef = useRef<HTMLDivElement>(null);

  // Close the menu on Escape — and claim it (capture, preventDefault), so a
  // container that closes on Escape (the aside panel) sees it was handled:
  // React's own handlers run at the root, before a bubbling document listener.
  // Only an Escape pressed in this composer's chat: with the aside panel open
  // there are two composers, and this menu must not eat the other chat's.
  useEffect(() => {
    if (!menuOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && escapeIsInScope(e.target, composerRootRef.current)) {
        e.preventDefault();
        setMenuOpen(false);
        textareaRef.current?.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [menuOpen]);

  /**
   * Whether something else in this composer owns an Escape right now — a
   * menu, the chip's popover, the keyword modal. Those close first; only a
   * second Escape cancels dictation. Read by the listener below through a ref
   * so it need not re-subscribe per keystroke.
   */
  const escapeOwnedElsewhere = showAutocomplete || keywordMenuOpen || menuOpen || !!sendMenu || chipPopoverOpen || saveKeywordBody !== null;
  const escapeOwnedElsewhereRef = useRef(escapeOwnedElsewhere);
  useEffect(() => {
    escapeOwnedElsewhereRef.current = escapeOwnedElsewhere;
  }, [escapeOwnedElsewhere]);

  // Escape cancels dictation in progress, claimed with preventDefault so the
  // aside panel does not also close on it. Capture phase, like the menu's: it
  // has to see the key before the panel's handler does — which is also why it
  // must be narrow. Only an Escape *in this composer*, or one with focus on
  // the page body (nowhere else for it to go); never one from elsewhere in
  // the chat (a bubble's copy menu), never while a modal is up, never one the
  // quote bar is about to use to clear a message selection, and never one a
  // menu of this composer owns.
  const dictationActive = dictation.active;
  const cancelDictation = dictation.cancel;
  useEffect(() => {
    if (!dictationActive) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      const root = composerRootRef.current;
      if (!root || escapeOwnedElsewhereRef.current || isModalOpen()) return;
      const target = e.target;
      const onBody = !(target instanceof Node) || target === document || target === document.body || target === document.documentElement;
      if (onBody) {
        const selection = window.getSelection();
        if (selection && !selection.isCollapsed && selection.rangeCount > 0 && !root.contains(selection.getRangeAt(0).commonAncestorContainer)) return;
      } else if (!root.contains(target)) return;
      e.preventDefault();
      cancelDictation();
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [dictationActive, cancelDictation]);

  return (
    <div
      ref={composerRootRef}
      // The page finds "the composer" by this (focus after the aside panel closes).
      data-composer=""
      style={{
        padding: "8px 12px",
        paddingBottom: "calc(8px + var(--safe-bottom))",
        borderTop: "1px solid var(--border)",
        background: "var(--bg-sidebar)",
        flexShrink: 0,
      }}
    >
      {/* Hidden file input */}
      <input ref={fileInputRef} type="file" multiple onChange={handleFileInput} style={{ display: "none" }} disabled={disabled} />

      {accessory}

      {/* Attachment previews */}
      <ImageUpload images={images} onImagesChange={setImages} />

      {voiceInput && <VoiceStatus state={dictation.state} showEscapeHint={!isMobile} />}

      {/* Message input area */}
      <div
        style={{
          display: "flex",
          gap: 8,
          alignItems: "flex-end",
        }}
      >
        {/* The input "box" is this wrapper, not the textarea: the chip has to
            read as sitting inside the field alongside the prose, so the border,
            background and radius live out here and the textarea is transparent.
            It was already the positioning context for the drag overlay and the
            paperclip button, so nothing else had to move. */}
        <div
          className="composer-field"
          style={{
            flex: 1,
            position: "relative",
            background: "var(--surface)",
            border: `1px solid ${dragActive || focused ? "var(--accent)" : "var(--border)"}`,
            borderRadius: 10,
            transition: "border-color 0.2s ease",
          }}
          onDrop={handleDrop}
          onDragOver={handleDragOver}
          onDragEnter={handleDragEnter}
          onDragLeave={handleDragLeave}
        >
          <SlashCommandAutocomplete
            matches={commandMatches}
            highlightedIndex={commandHighlight}
            onHighlight={(index) => setCommandHighlightChoice({ value: commandMatches[index], source: "pointer" })}
            // A highlight the pointer made goes with the pointer. Left behind,
            // it would turn a later Enter — which on an untouched menu means
            // "dismiss" — into a pick of whatever row the mouse last crossed.
            onPointerLeave={() => setCommandHighlightChoice((prev) => (prev?.source === "pointer" ? null : prev))}
            onSelect={handleCommandSelect}
            visible={showAutocomplete}
            listboxId={commandListboxId}
            commandDescriptions={commandDescriptions}
          />

          {/* Renders nothing when no keyword matches — which is exactly what
              makes `$HOME`, `$PATH` and LaTeX `$$…$$` harmless in prose. */}
          <KeywordAutocomplete
            matches={keywordMatches}
            totalMatches={keywordMatchTotal}
            highlightedIndex={keywordHighlight}
            onHighlight={(index) => setKeywordHighlightOverride({ value: index, source: "pointer" })}
            // Same rule as the `/` menu. Clearing only drops back to the
            // default — row 0 with a query, nothing on a bare `$` — so it
            // never fights the typed-query highlight, only undoes the mouse's.
            onPointerLeave={() => setKeywordHighlightOverride((prev) => (prev?.source === "pointer" ? null : prev))}
            onSelect={selectKeyword}
            listboxId={keywordListboxId}
          />

          {activeCommand && (
            <div style={{ padding: `8px ${fieldRightPad}px 0 12px` }}>
              <CommandChip
                // Keyed on the command: the chip caches the body it fetched,
                // so replacing one command with another has to be a new chip
                // and not the old one wearing a new name.
                key={activeCommand}
                name={activeCommand}
                chatId={chatId}
                folder={folder}
                space={space}
                activePlugins={activePlugins}
                description={commandDescriptions?.[activeCommand]}
                onRemove={() => changeActiveCommand(null)}
                onOpenChange={setChipPopoverOpen}
              />
            </div>
          )}

          <textarea
            ref={textareaRef}
            className="composer-textarea"
            value={value}
            onChange={(e) => {
              const next = e.target.value;
              const nextCaret = e.target.selectionStart ?? next.length;
              setValue(next);
              setAutocompleteDismissed(false);
              // A new value is a new `/` match list; a row chosen from the old one
              // must not be what the next Enter picks.
              setCommandHighlightChoice(null);
              // Typed text is the user's; a late command list must not rewrite it.
              setUnchippedValue(null);
              setCaret(nextCaret);
              // Typing re-derives the highlight from the query: an explicit
              // choice belongs to the match list it was made against, and that
              // list has just changed under it.
              setKeywordHighlightOverride(null);
              // …and so does the dismissal, which is on a token and not on an
              // offset. Dropping it the moment it stops describing what is
              // actually under the caret is what keeps one Escape from taking
              // the menu out for the rest of the composer session.
              //
              // A deliberate consequence, not a side effect: because the
              // dismissal is *dropped* rather than merely not-applying, leaving
              // the token and coming back re-opens the menu — Escape on `$rev`,
              // type " hello", arrow back into `$rev`, and it is up again. The
              // same goes for an edit elsewhere that shifts the token's offset.
              // #381 kept it shut forever, but that is precisely the sticky
              // offset-keyed behaviour that killed the feature for a whole
              // session; typing elsewhere and returning is a new interaction
              // rather than a continuation of the dismissed one. Pinned by
              // "re-opens on returning to a token the caret had left" — if that
              // test fails, the rule changed and wants re-deciding, rather than
              // relaxing back.
              setKeywordDismissal((prev) => (dismissalApplies(prev, findKeywordToken(next, nextCaret)) ? prev : null));
            }}
            onKeyDown={handleKeyDown}
            // The two menus are never open together (slash wins), so at most
            // one of these names a row.
            aria-autocomplete="list"
            aria-controls={commandMenuOpen ? commandListboxId : keywordMenuOpen ? keywordListboxId : undefined}
            aria-activedescendant={
              commandHighlight >= 0
                ? slashOptionId(commandListboxId, commandHighlight)
                : keywordHighlight >= 0
                  ? keywordOptionId(keywordListboxId, keywordHighlight)
                  : undefined
            }
            // A caret the user placed is theirs under the chat now on screen
            // — even if focus never left the textarea across a chat switch.
            onKeyUp={(e) => {
              focusedKeyRef.current = draftKey;
              syncCaret(e.currentTarget);
            }}
            onSelect={(e) => {
              focusedKeyRef.current = draftKey;
              syncCaret(e.currentTarget);
            }}
            onClick={(e) => {
              focusedKeyRef.current = draftKey;
              syncCaret(e.currentTarget);
            }}
            onInput={handleInput}
            onFocus={() => {
              setFocused(true);
              focusedKeyRef.current = draftKey;
            }}
            onBlur={() => setFocused(false)}
            placeholder={images.length > 0 ? "Add a message (optional)..." : "Send a message..."}
            disabled={disabled}
            rows={1}
            style={{
              display: "block",
              width: "100%",
              background: "transparent",
              border: "none",
              // No `outline: none` here, deliberately. The ring moves to the
              // wrapper (see `focused` above), but suppressing it inline would
              // outrank every rule in index.css and take the :focus-visible and
              // forced-colors fallbacks down with it. `.composer-textarea` owns
              // both halves of that trade-off in the stylesheet.
              padding: `10px ${fieldRightPad}px 10px 14px`,
              fontSize: 15,
              resize: "none",
              maxHeight: 120,
              lineHeight: 1.4,
            }}
          />

          {/* Drag overlay */}
          {dragActive && (
            <div
              style={{
                position: "absolute",
                inset: 0,
                borderRadius: 10,
                background: "var(--accent-bg)",
                border: "2px dashed var(--accent)",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                gap: 6,
                color: "var(--accent-text)",
                fontSize: 14,
                fontWeight: 500,
                pointerEvents: "none",
                zIndex: 5,
              }}
            >
              <ImageIcon size={16} />
              Drop files here
            </div>
          )}

          {/* Attachment button */}
          <button
            onClick={openFilePicker}
            disabled={disabled}
            style={{
              position: "absolute",
              right: 8,
              bottom: 8,
              width: 24,
              height: 24,
              borderRadius: 6,
              background: images.length > 0 ? "var(--accent)" : "var(--border)",
              color: images.length > 0 ? "var(--text-on-accent)" : "var(--text-muted)",
              border: "none",
              fontSize: 14,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              cursor: disabled ? "default" : "pointer",
              opacity: disabled ? 0.5 : 1,
              transition: "all 0.2s ease",
              zIndex: 6,
            }}
            title="Attach images or files"
          >
            <Paperclip size={14} />
          </button>

          {voiceInput && <VoiceInputButton dictation={dictation} disabled={disabled} />}
        </div>

        {/* Hamburger menu — consolidates save-draft and caller-supplied
            actions (e.g. model/effort picker on OR chats) into a single
            button whose menu expands upward above the composer. Always
            rendered: "Save as keyword" is unconditional, so the menu is never
            empty and there is nothing left for a visibility guard to decide. */}
        <div style={{ position: "relative", flexShrink: 0 }}>
          {menuOpen && (
            <>
              {/* Click-away overlay */}
              <div onClick={() => setMenuOpen(false)} style={{ position: "fixed", inset: 0, zIndex: 50 }} />
              <div
                style={{
                  position: "absolute",
                  bottom: "calc(100% + 8px)",
                  right: 0,
                  minWidth: 220,
                  zIndex: 51,
                  padding: 4,
                  borderRadius: 10,
                  background: "var(--surface)",
                  border: "1px solid var(--border)",
                  boxShadow: "var(--shadow-md)",
                }}
              >
                {/* On a phone there is no chevron and a long press on Send
                      is invisible, so the send variants are here too. */}
                {isMobile &&
                  offeredSendVariants(sendVariants).map((variant) => {
                    const spec = SEND_VARIANT_SPECS[variant];
                    const state = sendVariants![variant]!;
                    return (
                      <MenuRow
                        key={`send-${variant}`}
                        icon={spec.icon}
                        label={spec.label}
                        description={!state.enabled && state.reason ? state.reason : undefined}
                        disabled={!state.enabled || !canSend}
                        onClick={() => {
                          setMenuOpen(false);
                          void handleSendVariant(variant);
                        }}
                      />
                    );
                  })}
                {/* Built-in save-draft entry, followed by caller-supplied
                      entries (e.g. the per-chat model/effort picker). */}
                {onSaveDraft && (
                  <MenuRow
                    icon={<Edit size={16} />}
                    label="Save as draft"
                    title="Save as draft"
                    disabled={(!value.trim() && !activeCommand) || disabled}
                    onClick={() => {
                      setMenuOpen(false);
                      handleSaveDraft();
                    }}
                  />
                )}
                {/* Turn what is in the composer into a reusable `$keyword`.
                      Seeded from the selection when there is one, otherwise
                      from the whole composer — read off the DOM here because
                      the selection is not mirrored into state. */}
                <MenuRow
                  icon={<Braces size={16} />}
                  label="Save as keyword"
                  title="Save the composer's text as a reusable $keyword"
                  disabled={!value.trim() || disabled}
                  onClick={() => {
                    setMenuOpen(false);
                    const el = textareaRef.current;
                    const start = el?.selectionStart ?? 0;
                    const end = el?.selectionEnd ?? 0;
                    setSaveKeywordBody(end > start ? value.slice(start, end) : value);
                  }}
                />
                {menuItems.map((item) => (
                  <MenuRow
                    key={item.key}
                    icon={item.icon}
                    label={item.label}
                    title={item.title}
                    disabled={item.disabled}
                    active={item.active}
                    onClick={() => {
                      setMenuOpen(false);
                      item.onClick();
                    }}
                  />
                ))}
              </div>
            </>
          )}
          <button
            onClick={() => setMenuOpen((v) => !v)}
            title="More actions"
            style={{
              background: menuOpen ? "var(--border)" : "var(--bg-secondary)",
              color: "var(--text)",
              width: 40,
              height: 40,
              borderRadius: 10,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              fontSize: 16,
              flexShrink: 0,
              border: "1px solid var(--border)",
              cursor: "pointer",
              transition: "all 0.2s ease",
              position: "relative",
            }}
          >
            <Menu size={16} />
            {/* Pending-change badge (e.g. model/effort change awaiting next message) */}
            {menuHasActiveItem && (
              <span
                style={{
                  position: "absolute",
                  top: -3,
                  right: -3,
                  width: 10,
                  height: 10,
                  borderRadius: "50%",
                  background: "var(--accent)",
                  border: "2px solid var(--bg)",
                }}
              />
            )}
          </button>
        </div>

        {/* Send — a split button when the chat offers other ways to send:
            the chevron (desktop), a right-click or a long press (touch) open
            the send menu. Without variants, the plain button it always was. */}
        <div style={{ position: "relative", display: "flex", flexShrink: 0 }}>
          {sendMenu && (
            <SendMenu
              variants={sendVariants ?? {}}
              canSend={!!canSend}
              sendInterrupts={sendInterrupts}
              showShortcuts={!isMobile}
              openedByTouch={sendMenu.openedByTouch}
              initialFocus={sendMenu.initialFocus}
              onSend={handleSend}
              onVariant={(variant) => void handleSendVariant(variant)}
              onClose={() => setSendMenu(null)}
              returnFocusTo={textareaRef}
              scope={composerRootRef}
            />
          )}
          <button
            aria-label="Send"
            title={sendInterrupts ? "Send now — interrupts the current turn" : undefined}
            onClick={(e) => {
              // The click a long press or right-click leaves behind is not a
              // send. The flag is consumed on every click but honoured only for
              // a pointer's (detail > 0): a desktop right-click leaves no click
              // behind to consume it, and the next keyboard press of Send
              // (Enter/Space, detail 0) must not be the one it swallows.
              const suppressed = hasSendMenu && sendPress.consumeClickSuppression();
              if (suppressed && e.detail > 0) return;
              handleSend();
            }}
            {...(hasSendMenu && !disabled ? sendPress.handlers : {})}
            disabled={!canSend}
            style={{
              background: !canSend ? "var(--border)" : "var(--accent)",
              color: "var(--text-on-accent)",
              width: 40,
              height: 40,
              borderRadius: hasSendMenu && !isMobile ? "10px 0 0 10px" : 10,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              fontSize: 18,
              flexShrink: 0,
              border: "none",
              cursor: !canSend ? "default" : "pointer",
              transition: "background 0.2s ease",
            }}
          >
            <ArrowUp size={18} />
          </button>
          {hasSendMenu && !isMobile && (
            <button
              aria-label="More ways to send"
              aria-haspopup="menu"
              aria-expanded={!!sendMenu}
              title="More ways to send"
              disabled={disabled}
              onClick={() => setSendMenu((open) => (open ? null : { openedByTouch: false }))}
              style={{
                background: !canSend ? "var(--border)" : "var(--accent)",
                color: "var(--text-on-accent)",
                width: 22,
                height: 40,
                borderRadius: "0 10px 10px 0",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                flexShrink: 0,
                border: "none",
                borderLeft: "1px solid var(--bg-sidebar)",
                cursor: disabled ? "default" : "pointer",
                transition: "background 0.2s ease",
              }}
            >
              <ChevronDown size={14} />
            </button>
          )}
        </div>
      </div>

      {/* Why Send is greyed out (or what the last refused send ran into),
          where the user is looking. The live region stays mounted and only its
          content changes: a region inserted already filled is not announced by
          some screen readers. */}
      <div role="status" aria-label="Send status" style={{ display: "flex", justifyContent: "center", marginTop: sendBlockedReason || composerNotice ? 4 : 0 }}>
        {sendBlockedReason ? (
          <span
            data-testid="send-blocked-reason"
            style={{ display: "flex", alignItems: "center", justifyContent: "center", flexWrap: "wrap", gap: 8, fontSize: 12, color: "var(--warning)" }}
          >
            <span>{sendBlockedReason}</span>
            {sendBlockedAction && (
              <button
                type="button"
                onClick={sendBlockedAction.onClick}
                style={{
                  fontSize: 12,
                  padding: "1px 8px",
                  borderRadius: 4,
                  border: "1px solid var(--border)",
                  background: "var(--surface)",
                  color: "var(--text)",
                  cursor: "pointer",
                }}
              >
                {sendBlockedAction.label}
              </button>
            )}
          </span>
        ) : composerNotice ? (
          <span data-testid="composer-notice" style={{ fontSize: 12, color: "var(--warning)", textAlign: "center" }}>
            {composerNotice}
          </span>
        ) : null}
      </div>

      {/* While a run is going, say what Enter does to it — and the way not to. */}
      {showBusyHint && (
        <div
          role="note"
          style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 6, fontSize: 12, color: "var(--text-muted)", marginTop: 4 }}
        >
          <span>Enter interrupts the agent · {isApplePlatform() ? "⌥Enter" : "Alt+Enter"} enqueues</span>
          <button
            type="button"
            aria-label="Don't show this hint again"
            title="Don't show again"
            onClick={() => {
              saveBusyHintDismissed(true);
              setBusyHintDismissed(true);
            }}
            style={{ display: "flex", padding: 2, border: "none", background: "transparent", color: "var(--text-muted)", cursor: "pointer" }}
          >
            <X size={12} />
          </button>
        </div>
      )}

      {/* Attachment count indicator */}
      {images.length > 0 && (
        <div
          style={{
            fontSize: 12,
            color: "var(--text-muted)",
            marginTop: 4,
            textAlign: "center" as const,
          }}
        >
          {images.length} file{images.length === 1 ? "" : "s"} attached
        </div>
      )}

      <SaveKeywordModal
        isOpen={saveKeywordBody !== null}
        initialBody={saveKeywordBody ?? ""}
        onClose={() => setSaveKeywordBody(null)}
        onSaved={(keyword) => {
          setSaveKeywordBody(null);
          onKeywordCreated?.(keyword);
        }}
      />
    </div>
  );
}
