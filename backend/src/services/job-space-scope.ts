/**
 * Which space a job's runs land in, and whether that takes app plugins (and
 * so their hooks, guards included) away compared with a baseline.
 *
 * A run with no root card files each step's chat with `resolveNewChatSpace`:
 * the job's `defaults.spaceId` when it names a live space, else the folder
 * rules for the step's folder. So both the requested space and every step's
 * folder decide where a run lands, not `defaults.spaceId` alone.
 *
 * - At write and spawn time (agent tools, API keys) every landing space the
 *   definition can name statically is checked against the writer's own
 *   space (an API key's is the default space), and a `defaults.spaceId` that
 *   names no live space is refused. A landing space the job already had is
 *   left alone (the operator's choice, or checked when written).
 * - At run time ({@link runLandingSpace}) a step whose folder is only known
 *   then (an `{{inputs.*}}` template, a scheduled or triggered run) is filed
 *   into the job's own space instead when its folder would land it in a space
 *   that leaves out a plugin of that one. The operator's static choices stand.
 */
import { DEFAULT_SPACE_ID, type JobDefinition, type SpaceAgentScope } from "shared";
import { getSpace, spaceForFolder } from "./space-store.js";
import { narrowsPluginScope } from "./space-agent-scope.js";
import { resolveJobSessionFolder } from "./job-session-folder.js";
import { getJob } from "./job-store.js";
import { createLogger } from "../utils/logger.js";

const log = createLogger("job-space-scope");

/**
 * `resolveNewChatSpace` (space-service.ts) for a chat with no tree to join:
 * the requested space when it is live, else the folder rules. Repeated here
 * rather than imported: space-service reaches claude.ts, which imports the
 * job runner that imports this module. Pinned to it by
 * job-space-scope.parity.test.ts.
 */
export function landingFor(requested: string | undefined, folder: string): string {
  if (requested) {
    const space = getSpace(requested);
    if (space && !space.archived) return space.id;
  }
  return spaceForFolder(folder);
}

type Defaults = NonNullable<JobDefinition["defaults"]>;

const isTemplate = (folder: string) => folder.includes("{{");

/** Every step-like object of a definition (agent and poll steps, parallel branches, …), at any depth. */
function sessionShapes(value: unknown, out: Record<string, unknown>[] = [], depth = 0): Record<string, unknown>[] {
  if (depth > 32 || !value || typeof value !== "object") return out;
  if (Array.isArray(value)) {
    for (const v of value) sessionShapes(v, out, depth + 1);
    return out;
  }
  const rec = value as Record<string, unknown>;
  if ("type" in rec || "folder" in rec || "agentAlias" in rec) out.push(rec);
  for (const v of Object.values(rec)) if (v && typeof v === "object") sessionShapes(v, out, depth + 1);
  return out;
}

function defaultsOf(def: unknown): Defaults {
  const d = (def as { defaults?: unknown } | null)?.defaults;
  return d && typeof d === "object" ? (d as Defaults) : {};
}

/** The requested space id, when one is given. */
function requestedOf(def: unknown): string | undefined {
  const id = defaultsOf(def).spaceId;
  return typeof id === "string" && id ? id : undefined;
}

/**
 * The spaces a run of `def` with no root card can land in, from what the
 * definition says before it runs: the requested space when live, else the
 * folder rules for each step's static folder. Templated folders are only
 * known at run time ({@link runLandingSpace}).
 */
export function staticLandingSpaces(def: unknown, seen: Set<unknown> = new Set()): string[] {
  const defaults = defaultsOf(def);
  const requested = requestedOf(def);
  const out = new Set<string>();
  // A sub-job (`type: "job"`) runs another definition, with no root card when this run has none: its spaces count too.
  if (!seen.has(def) && seen.size < 16) {
    seen.add(def);
    for (const s of sessionShapes((def as { steps?: unknown } | null)?.steps)) {
      if (s.type === "job" && typeof s.jobId === "string" && !seen.has(s.jobId)) {
        seen.add(s.jobId);
        const child = getJob(s.jobId);
        if (child) for (const sp of staticLandingSpaces(child, seen)) out.add(sp);
      }
    }
  }
  const folders = [resolveJobSessionFolder({}, defaults as never)];
  for (const s of sessionShapes((def as { steps?: unknown } | null)?.steps)) {
    try {
      folders.push(resolveJobSessionFolder(s as never, defaults as never));
    } catch {
      /* an unknown agent: the runner refuses that step */
    }
  }
  for (const folder of folders) {
    if (typeof folder !== "string" || isTemplate(folder)) continue;
    out.add(landingFor(requested, folder));
  }
  return [...out];
}

const scopeOf = (spaceId: string): SpaceAgentScope | undefined => getSpace(spaceId)?.agentScope;

/**
 * Why `def`, written or spawned by someone whose own space is `baseline`,
 * may not run as it says, or null. Refused: a `defaults.spaceId` that names
 * no live space (unless the job already had it), and any landing space that
 * leaves out a plugin of `baseline` (unless the job already landed there).
 */
export function jobSpaceRefusal(def: unknown, baseline: string, existing?: unknown): string | null {
  const requested = requestedOf(def);
  if (requested && requested !== requestedOf(existing)) {
    const space = getSpace(requested);
    if (!space || space.archived)
      return `space "${requested}" ${space ? "is archived" : "does not exist"}; a job's runs would then be filed by folder rules instead. Name a live space, or leave spaceId out.`;
  }
  const allowed = new Set(existing ? staticLandingSpaces(existing) : []);
  for (const landing of staticLandingSpaces(def)) {
    if (allowed.has(landing)) continue;
    if (narrowsPluginScope(scopeOf(baseline), scopeOf(landing)))
      return `this job's runs would be filed into space "${getSpace(landing)?.name ?? landing}", which leaves out app plugins (and their hooks) that ${baseline === DEFAULT_SPACE_ID ? "the default space" : `space "${getSpace(baseline)?.name ?? baseline}"`} has.`;
  }
  return null;
}

/**
 * The space to file one step's chat of a run with no root card into, given
 * the step's folder as interpolated at run time. The space `resolveNewChatSpace`
 * would choose, unless the folder is new (not one the definition names
 * statically) and its space leaves out a plugin of the job's own space: then
 * the job's own space, logged.
 */
export function runLandingSpace(def: JobDefinition, folder: string, runId: string): string {
  const requested = requestedOf(def);
  const landing = landingFor(requested, folder);
  const approved = staticLandingSpaces(def);
  if (approved.includes(landing)) return landing;
  const own = landingFor(requested, resolveJobSessionFolder({}, defaultsOf(def) as never));
  if (!narrowsPluginScope(scopeOf(own), scopeOf(landing))) return landing;
  log.warn(
    `Run ${runId}: a step's folder ${folder} would file it into space "${landing}", which leaves out app plugins of the job's own space "${own}"; filed into "${own}" instead`,
  );
  return own;
}
