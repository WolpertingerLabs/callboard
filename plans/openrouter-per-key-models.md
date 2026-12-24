# OpenRouter model lists per API key

Status: approved 2026-12-24 with the recommended answers (section 10). PR 1 (backend)
is implemented; PR 2 (frontend) follows, stacked on it.

Every OpenRouter list in callboard comes from the public `GET /models`, fetched
without a key, so pickers offer models the user's key can't use, and Claude's
role defaults can name one. This plan makes pickers and defaults use
`GET /models/user` with the key that chat or setting will really run on, and
labels the list whenever that isn't possible.

## 1. Measured facts

Live API, 2026-12-24, one real restricted key (via mcp-proxy) and no key.

| Fact | Consequence |
|---|---|
| `/models` ignores `Authorization`; `/models/user` without a valid key is 401 | A different URL is needed, not a header |
| Key's list: 94 models (83 with tools), **all** of them in the public 489 (432) | Public is a safe fallback for metadata |
| For those 94, metadata differs from public: `supported_parameters` on 64, **`pricing` on 28**, `context_length` on 5, `reasoning` on 1 (`default_effort` only) | pi's cost lookup should prefer the key's entry |
| Public newest Opus is `claude-opus-5.6`; this key's is `claude-opus-5.5` | The role default is wrong for this key today |
| `/models/user?output_modalities=speech` filters (5, public 56); `=transcription` too (1) | Voice and speech pickers can be filtered |
| `/audio/speech/models/user` is 404 | Speech voices and formats stay public; intersect by id |
| `https://openrouter.ai/api/models/user` is 404 ("missing /v1") | Claude's base URL (`…/api`) needs `/v1` added |
| `us.` and `eu.openrouter.ai` answer 401 on `/api/v1/models/user` | Regional hosts have the endpoint |
| With `?limit=2`, `links.next` is a relative path | Resolve it against the page URL |
| A key containing a line break makes `fetch` throw an error that **quotes the key** | Validate first; never log a keyed fetch's error text |

Not verified: other kinds of key restriction, and what custom gateways do with
`/models/user`. The fallback rules cover any answer.

Code findings that shape the design:

- The pickers choose "OpenRouter list or native list" from `/system-info`,
  which describes the *active* profile. Picking another profile in New chat
  doesn't change it. Fork hand-off and Ask aside always show the native
  Claude/Codex list. `/codex/reasoning` also uses the active profile only.
- `piApiKey` belongs to whatever `piProviderId` is. The pi picker often asks for
  `providerId=openrouter` regardless, so the key could be, say, an Anthropic key.
  It must not be sent to OpenRouter.
- pi already fetches `/models/user` itself on a keyed turn and saves the result
  to a `models-store.json` shared by all pi chats, so its bundled list can
  reflect another key. A keyed picker must take its ids from our list, not pi's.

## 2. Consumers

"Key's list" = filtered. "Metadata" = facts about an id already chosen.

| Consumer | Needs | Key, base URL, profile |
|---|---|---|
| Claude picker: new chat, composer, cron, triggers, hand-off, aside | Key's list | `claudeCodeOpenRouterApiKey` + `claudeCodeOpenRouterBaseUrl` (+`/v1`), selected Claude profile |
| Settings → Claude model fields and placeholders | Key's list | Same, the profile being edited |
| Claude role defaults (`latestAnthropicRoleModels`, both env builders) | Key's list | Same, from the turn's `EffectiveSettings` |
| Codex picker (all places) and Settings field | Key's list | `codexOpenRouterApiKey` + `codexOpenRouterBaseUrl`, selected Codex profile |
| Codex routed by the user's own `config.toml` | Public | Callboard holds no key for it |
| pi picker and Settings field | Key's list | `piApiKey` + `piBaseUrl`, selected pi profile, **only if its `piProviderId` is `openrouter`** (or blank) |
| Settings → OpenRouter utility tiers | Key's list | `openRouterApiKey` + `openRouterBaseUrl`, OpenRouter profile being edited |
| Voice and read-aloud pickers | Key's list | Same as utility |
| Model aliases (pi column) | Key's list | Active pi profile: aliases belong to no profile. Free text still works |
| MCP `list_openrouter_models` | Key's list | Calling chat's engine and profile if routed via OpenRouter, else the utility key; optional `provider` / `apiProfile` |
| Reasoning lookups, job effort validation | Metadata | Public list at the execution endpoint, **unchanged** |
| pi run path (price, context for a synthesized model) | Metadata | Key's entry, else public |
| Voice model kind, speech voices and formats at run time | Metadata | Public, unchanged |
| Subscription via OpenRouter (Claude, Codex) | Neither | Native lists, unchanged (section 5) |

Reasoning stays public because efforts didn't differ and the one field that did
(`default_effort`) is already discarded. A model missing from the key's list
therefore can't lose capabilities or have a stored effort refused.

## 3. Backend design

### Whose key: `openrouter-model-source.ts`

`openRouterModelSource(settings: EffectiveSettings, surface)` returns
`{ baseUrl, apiKey? }` for `surface` = `claude-code | codex | pi | openrouter`.
It is the only place that pairs a key with a host, always from the same settings
object and the same provider's fields. It returns no key when the surface isn't
routed through OpenRouter, when pi's provider isn't `openrouter`, or when a
credential exists only in the environment.

Routes resolve settings through the existing door: `new-chat` with the profile
for the engines. For the OpenRouter tab, the `background` scope gains an
optional `openRouterProfile`; an unknown id throws `ApiProfileMissingError`.

### The cache: `openrouter-key-models.ts`

- **Key:** URL (with query) + HMAC-SHA256 of the API key under a random
  per-process secret. Memory only; never logged or returned.
- **Key change:** a new key is a different entry, so the old list, including
  carry-forward after a failure, can't be reached from it.
- **Bounds:** 16 entries, least recently used evicted. An evicted entry's
  in-flight fetch finishes into the detached entry.
- **Timing:** success 1 h, any failure 60 s (the current values). 15 s timeout
  per listing. Concurrent readers share one fetch. "Refresh list" forces one.
- Parsing is shared with `openrouter-models.ts`. The existing public caches stay.

### Fetch rules

- Refuse a base URL that isn't http(s) or carries credentials, a query or a hash,
  a bare trailing `?` or `#` included: the path would become part of it. Refuse a key with control or non-ASCII characters.
- `redirect: "manual"`: any redirect is a failure, never followed with a key.
- Pagination: follow `links.next` only on the same origin and path, at most 10
  pages. If a page fails, the whole listing fails: a partial list would look
  like a filter.
- Logs carry only surface, reason, HTTP status and the host's origin, for public
  fetches too: a gateway's path can hold a token.
- An id on two pages is kept once.

### How long anything waits: `openrouter-list-wait.ts`

One rule for every list (a key's, a host's public one, speech voices) and every
run path (Claude, pi, voice, read aloud):

| The list | A turn waits |
|---|---|
| Fresh | Not at all |
| Latest attempt failed, or a wait for it timed out | Not at all |
| Aged out, latest attempt succeeded | At most 1 s, then uses the old one |
| Never fetched | At most 5 s |

The fetch goes on in the background and is retried when due, but only a success
makes turns wait again, so one outage costs one wait per list. Waits are measured
from when the fetch started. Lists needed together load at the same time, so they
share one wait, and a public list needed only after the key's was refused gets what
is left of it. A picker waits at most 5 s for anything that isn't fresh.

The state is per list, not per key: a key's models, transcription models and speech
models are separate lists, so one outage can cost one wait for each.

### Claude role defaults

`latestAnthropicRoleModels` takes the settings and reads that key's list. The env
builder is synchronous, so the three callers that send content (`claude.ts`,
`quick-completion.ts`, `chat-model-completion.ts`) first await a warm-up under the
rule above, only when routed with a stored key and with a role field blank.

- Key's list known: newest model it allows for the role. If it allows none, set
  nothing, because a public pick would name a model the key can't use.
- Key's list unknown (any fallback in section 4): the pick from the public list of
  the *same host*, never the account-wide host's. The warm-up loads it alongside.

Rejected: using `~anthropic/claude-opus-latest`, which OpenRouter resolves per
key. Claude Code infers model features from the name, so that is a riskier change.

### pi

- Key's list known: exactly those ids, using pi's name, description and efforts
  where pi has the model. pi-only ids are dropped.
- Otherwise: pi's list plus the public overlay.
- For a request that names a profile, "pi's list" is the one its package ships, not
  the shared `models-store.json`, which holds what the last keyed turn narrowed it
  to: another key's models and descriptions.
- A run waits for the key's list only when pi doesn't know the model itself, and at
  most 1 s when the public entry is in hand: the key's only refines the price.

### Voice and read-aloud defaults

A blank model setting means today's fixed default if the key can use it, or if the
key's list is empty or unknown. Otherwise:

- Voice: the first model of the key's list as shown (transcription models by id,
  then chat models by id).
- Read aloud: the first by id that answers mp3 and names its voices, with its first
  voice; else the first that answers mp3, with no voice sent.
- Read aloud with a voice saved: only a model that lists that voice, since a saved
  voice is never changed. Without one, today's default and the saved voice.
- A key whose speech models are all pcm or wav gets no substitute: read aloud needs
  mp3, so today's default stays although the key can't use it. The scoped response
  is then `list: "key"` with a `defaultModel` that isn't in the list.

Scoped responses report this as `defaultModel` / `defaultVoice`, from the function
the run uses. A saved model is never changed.

### Two things left as they are

- A forced refresh joins a fetch already running, as the public catalog does. Its
  answer can predate the press by a few seconds.
- `POST /api/models/refresh` says `ok: true` with a rejected key: what the picker
  will show, the public list, was fetched. The list response carries the reason.

## 4. Fallback rules

"Public" is the public list from the *same* base URL, sent without a key.

| Case | Shown | Label | Why |
|---|---|---|---|
| No key (or only an environment one) | Public | `no-key` | Pickers must work before setup |
| 401 / 403, or malformed key | Public; this key's old list is dropped | `key-rejected` | The old list no longer describes what it can use |
| 404 / 405, or 200 without a `data` array; never had a list | Public | `unsupported` | The gateway has no such endpoint; not an error |
| The same, after a list for this key | Last good list, `refreshFailed` | none | The endpoint exists, so this is temporary |
| 429, 5xx, timeout, network, redirect, or the public voices listing (read aloud) failing | This key's last good list, `refreshFailed`; if none, public | none / `unavailable` | Temporary; the last list is still the best answer |
| 200 with no tool-calling models | Empty list | filtered | True answer; showing public would hide it |
| Settings unreadable | Empty, `refreshFailed` | none | The configured host is unknown (current rule) |
| Named profile missing | 409 with the existing code | n/a | Never another profile's list |
| Named profile without its key | Public, default host | `no-key` | It is still being set up |

The picker footer states it: "Models this key can use", or "All OpenRouter
models" plus the reason (no key saved / key rejected / this endpoint can't filter
by key / couldn't check this key). The screen-reader text says the same.

## 5. Credential safety

- A key goes only to the base URL stored beside it, and never across a redirect.
- Named profiles use only their own fields, via `resolveEffectiveSettings`.
- The UI sends engine + profile id. No endpoint accepts a key, so Settings lists
  models for the *saved* key and reloads after a save (already wired).
- Environment credentials aren't used for listings, even on Default: they may
  belong to another host, and callboard doesn't own them. Labelled `no-key`.
- **Subscription via OpenRouter:** the login token is never used for a listing.
  These modes run native model names, so their pickers keep the native lists;
  the linked OpenRouter key isn't used to filter them.

## 6. Wire changes

All optional; nothing existing changes meaning. `stream.ts` isn't touched.

| Where | Added |
|---|---|
| `GET /api/openrouter/models` | Query `provider` (`claude-code`, `codex`, `openrouter`), `apiProfile` |
| `GET /api/pi/models` | Query `apiProfile` |
| `GET /api/voice/models`, `/voice/speech/models` | Query `apiProfile` (an OpenRouter profile) |
| Those four responses | `list?: "key" \| "public"`, `listReason?`. With an `apiProfile`, the voice ones' `defaultModel` / `defaultVoice` follow the key's list (`defaultVoice` is `""` when none is sent) |
| `GET /api/openrouter/models?provider=claude-code` | `roleDefaults?: { opus?, sonnet?, haiku? }` |
| `POST /api/models/refresh` | Body `surface?`, `apiProfile?`; throttled per cache entry |
| `GET /api/codex/reasoning` | Query `apiProfile` |
| `GET /api/agent-settings/profiles` rows | `usesOpenRouter?`, `piProviderId?` |
| MCP `list_openrouter_models` | Inputs `provider?`, `apiProfile?`; output `list`, `listReason?`, `refreshFailed?` |

A request without the new parameters gets today's public list. That matters for
old tabs: they use one list for every picker, so filtering it by any single key
would be wrong. A new tab on an old daemon gets no `list` field and shows no label.

## 7. Frontend design

- `useModelCatalog` keys OpenRouter and pi entries by surface + profile id.
- `OpenRouterModelSelector` and `PiModelSelector` take that scope as props.
- `ProviderConfigPicker`, `ForkHandoffModal` and `AskAsideControls` receive the
  selected profile and choose OpenRouter or native from its `usesOpenRouter`,
  falling back to `/system-info` on an older daemon.
- Settings passes the profile being edited, `"default"` included.
- The fields remain free text, so a saved model, alias or typed slug missing from
  the list still shows and is sent as is. Nothing validates against the list.

## 8. PR split

1. **Backend:** source resolver, cache, role defaults, pi, voice/speech, routes,
   refresh, MCP tool, CLAUDE.md note. It ships alone: old frontends see the same
   lists, and the role-default fix takes effect immediately.
2. **Frontend** (stacked): scoped hook, pickers, labels, Settings.

Tests use a fake local gateway and assert on what it received:

- each surface and profile sends its own key to its own host; an Anthropic pi key
  is never sent to OpenRouter; nothing is sent after a cross-origin redirect;
- every row of the fallback table; a key change during a fetch and after a failure;
- pagination: a foreign-origin `next`, a failed second page, the page cap;
- no key or digest in logs or responses, including the line-break case;
- role defaults: older allowed Opus, none allowed, cold cache, stalled gateway;
- pi: narrowed store from another key, key price preferred, public metadata fallback;
- requests without parameters are unchanged; UI labels and profile switching.

Then a throwaway server (temporary HOME and data dirs, spare ports) for a UI pass,
and one live `/models/user` check through mcp-proxy.

## 9. Left out

- A "this key can't use this model" warning beside a saved value. Variants
  (`:nitro`), presets and aliases would cause false warnings.
- Retrying a gateway's plain `/models` with the key when `/models/user` is missing.
- Filtering by a key typed but not saved.
- Persisting lists to disk, or a background timer for keyed lists.
- Changing what pi writes to its shared `models-store.json`; pickers for a profile
  just don't read it.

## 10. Decisions

1. **Environment OpenRouter keys are not used for listings**, even on Default.
   Those pickers show the public list, labelled `no-key`.
2. **The MCP tool defaults to the calling chat's own key** if it runs through
   OpenRouter, else the utility key that chat would use.
3. **An agent may name another profile in the MCP tool.** It returns model names
   and prices only, and `list_api_profiles` already names the profiles.
4. **A role the key allows no model for stays unset.** A public pick would name a
   model the key can't use.
5. **The profile-blind pickers are fixed in this work**: the optional parameters
   and profile-listing fields in PR 1, the pickers in PR 2.

Added on approval:

- The warm-up wait is measured from when the *fetch* started, not when the turn
  did (since round 1 of review, under the rule in section 3).
- `GET /api/openrouter/models?provider=claude-code` also returns `roleDefaults?`,
  computed by the function the env builder uses, so Settings (PR 2) can show
  exactly what will be set instead of computing its own.
- A model the user saved explicitly is never replaced or dropped.
