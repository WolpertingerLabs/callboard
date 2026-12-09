import { isAbsolute } from "path";
import { Router, type Response } from "express";
import {
  getGitDiffStructured,
  getGitFileDiff,
  tryGetGitBranchesAsync,
  tryGetGitWorktreesAsync,
  readRepoFile,
  validateFilename,
  validateFolderPath,
} from "../utils/git.js";
import { generateBranchName } from "../services/quick-completion.js";
import { SettingsUnreadableError, apiProfileRefusal, resolveEffectiveSettings, type EffectiveSettings } from "../services/effective-settings.js";
import { hasNamedHarnessProfiles } from "../services/api-profiles.js";
import { isRoutableProvider } from "../agents/ports/AgentProvider.js";
import { buildGitOverview } from "../services/git-overview.js";
import { buildChatPrs } from "../services/chat-prs.js";
import { setSandboxedContentHeaders } from "../utils/served-content.js";

export const gitRouter = Router();

/** The resolved folder, or null after answering 400 for an invalid one. */
function validatedFolder(rawFolder: string, res: Response): string | null {
  try {
    return validateFolderPath(rawFolder);
  } catch (err: any) {
    res.status(400).json({ error: err.message });
    return null;
  }
}

/** False after answering 400 for a filename that is absolute or traverses. */
function validFilename(filename: string, res: Response): boolean {
  try {
    validateFilename(filename);
    return true;
  } catch (err: any) {
    res.status(400).json({ error: err.message });
    return false;
  }
}

/**
 * List local branches for a git repository: the current branch first, then
 * the rest by most recent commit (committer date, newest first), names breaking
 * ties. The order is the whole payload of that promise — `branches` is still a
 * plain array of names, so a bundle that predates the ordering shows it without
 * knowing, and a bundle newer than its daemon gets the alphabetical list it
 * always did.
 *
 * Empty arrays with a 200 mean git *answered*: not a repository, or no
 * branches. When git gave no answer at all the route says so with a 503
 * instead, for either half — see the handler.
 *
 * `checkedOut` is an additive sibling of `branches`: which of them are occupied
 * by a worktree, and where. Picking such a branch runs the chat in *that*
 * directory rather than switching this one (`switchBranch` in `utils/git.ts`),
 * which is behaviour the UI could not describe without knowing the paths.
 * Optional on purpose — a bundle predating it just ignores the key.
 */
gitRouter.get("/branches", async (req, res) => {
  // #swagger.tags = ['Git']
  // #swagger.summary = 'List git branches'
  // #swagger.description = 'Returns local branches for a git repository, the current branch first and the rest most recently committed first, plus which of them are checked out in a worktree and where.'
  /* #swagger.parameters['folder'] = { in: 'query', required: true, type: 'string', description: 'Absolute path to the git repository' } */
  /* #swagger.responses[200] = { description: "Branch names, plus an optional checkedOut array of { branch, path, isMainWorktree } for the branches occupied by a worktree" } */
  /* #swagger.responses[400] = { description: "Missing or invalid folder" } */
  /* #swagger.responses[503] = { description: "git gave no answer (it timed out, was killed or could not be run). Distinct from a 200 with empty arrays, which means git answered: not a repository, or no branches." } */
  const rawFolder = req.query.folder as string;
  if (!rawFolder) return res.status(400).json({ error: "folder query param is required" });

  const folder = validatedFolder(rawFolder, res);
  if (folder === null) return;

  try {
    // Two spawns, off the event loop and side by side. One `for-each-ref` with
    // `%(worktreepath)` could answer both, but not identically: it cannot say
    // which worktree is the main one, and it needs git 2.23. `worktree list`
    // stays the single source for `checkedOut`.
    const [branches, worktrees] = await Promise.all([tryGetGitBranchesAsync(folder), tryGetGitWorktreesAsync(folder)]);
    // `null` is "no answer came" (a timeout, a kill, git not spawned), which is
    // not "no branches": answering 200 with `[]` would have the picker replace
    // a good listing with an empty one on a refetch and describe every branch
    // as new. Either half missing fails the whole answer — a `branches` without
    // its `checkedOut` would claim that nothing is checked out elsewhere.
    if (branches === null || worktrees === null) {
      return res.status(503).json({ error: "Failed to list branches", details: "git gave no answer" });
    }
    // Detached-HEAD worktrees hold no branch, so there is nothing for a caller
    // to match a branch name against — drop them rather than emit a null.
    const checkedOut = worktrees
      .filter((wt): wt is typeof wt & { branch: string } => wt.branch !== null)
      .map((wt) => ({ branch: wt.branch, path: wt.path, isMainWorktree: wt.isMainWorktree }));
    res.json({ branches, checkedOut });
  } catch (err: any) {
    res.status(500).json({ error: "Failed to list branches", details: err.message });
  }
});

/**
 * Get structured git diff with file metadata, untracked files, and large file gating.
 */
gitRouter.get("/diff", async (req, res) => {
  // #swagger.tags = ['Git']
  // #swagger.summary = 'Get structured git diff'
  // #swagger.description = 'Returns per-file diff data including untracked files, with large file gating.'
  /* #swagger.parameters['folder'] = { in: 'query', required: true, type: 'string', description: 'Absolute path to the git repository' } */
  /* #swagger.responses[200] = { description: "Structured diff response with files array" } */
  /* #swagger.responses[400] = { description: "Missing or invalid folder" } */
  const rawFolder = req.query.folder as string;
  if (!rawFolder) return res.status(400).json({ error: "folder query param is required" });

  const folder = validatedFolder(rawFolder, res);
  if (folder === null) return;

  try {
    const files = await getGitDiffStructured(folder);
    res.json({ files });
  } catch (err: any) {
    res.status(500).json({ error: "Failed to get diff", details: err.message });
  }
});

/**
 * Get the diff for a single file on demand (for large files).
 */
gitRouter.get("/diff/file", async (req, res) => {
  // #swagger.tags = ['Git']
  // #swagger.summary = 'Get single file diff'
  // #swagger.description = 'Returns the diff for a single file, used for on-demand loading of large files.'
  /* #swagger.parameters['folder'] = { in: 'query', required: true, type: 'string' } */
  /* #swagger.parameters['filename'] = { in: 'query', required: true, type: 'string' } */
  const rawFolder = req.query.folder as string;
  const filename = req.query.filename as string;

  if (!rawFolder) return res.status(400).json({ error: "folder query param is required" });
  if (!filename) return res.status(400).json({ error: "filename query param is required" });

  const folder = validatedFolder(rawFolder, res);
  if (folder === null) return;

  // A rejected filename is the client's error, not a failed diff.
  if (!validFilename(filename, res)) return;

  try {
    const result = await getGitFileDiff(folder, filename);
    res.json(result);
  } catch (err: any) {
    res.status(500).json({ error: "Failed to get file diff", details: err.message });
  }
});

/**
 * Serve raw file content for media previews (images, videos).
 */
gitRouter.get("/diff/file/raw", (req, res) => {
  // #swagger.tags = ['Git']
  // #swagger.summary = 'Get raw file content'
  // #swagger.description = 'Serves raw file bytes for media previews in the diff view.'
  /* #swagger.parameters['folder'] = { in: 'query', required: true, type: 'string' } */
  /* #swagger.parameters['filename'] = { in: 'query', required: true, type: 'string' } */
  const rawFolder = req.query.folder as string;
  const filename = req.query.filename as string;

  if (!rawFolder) return res.status(400).json({ error: "folder query param is required" });
  if (!filename) return res.status(400).json({ error: "filename query param is required" });

  const folder = validatedFolder(rawFolder, res);
  if (folder === null) return;

  if (!validFilename(filename, res)) return;

  try {
    const { buffer, contentType } = readRepoFile(folder, filename);
    res.setHeader("Content-Type", contentType);
    res.setHeader("Content-Length", buffer.length);
    res.setHeader("Cache-Control", "no-cache");
    // Repository bytes (a cloned repo's .svg included): never a document on the app origin.
    setSandboxedContentHeaders(res);
    res.end(buffer);
  } catch (err: any) {
    if (err.message === "File not found") {
      return res.status(404).json({ error: "File not found" });
    }
    res.status(500).json({ error: "Failed to read file", details: err.message });
  }
});

/**
 * Generate a git-safe branch name from a natural language prompt.
 * Uses AI to produce a <type>/<kebab-case-description> format branch name.
 *
 * No first-party caller: this bundle never called it, and its client wrapper
 * was deleted rather than left to look load-bearing. Kept because it is
 * published REST surface in swagger, and because it is the obvious way to give
 * the branch picker a real name preview instead of "named from your first
 * message" — at the cost of a completion call on prompt blur.
 */
gitRouter.post("/generate-branch-name", async (req, res) => {
  // #swagger.tags = ['Git']
  // #swagger.summary = 'Generate a branch name from a prompt'
  // #swagger.description = 'Uses AI to generate a git-safe branch name from a natural language request.'
  /* #swagger.requestBody = {
    required: true,
    content: {
      "application/json": {
        schema: {
          type: "object",
          required: ["prompt"],
          properties: {
            prompt: { type: "string", description: "Natural language description to generate a branch name from" },
            provider: { type: "string", description: "Harness of the chat the branch is for. Optional; the prompt is sent with the settings that chat will run with." },
            apiProfile: { type: "string", description: "API profile (name or id) the new chat will run on. Required once any named Claude Code, Codex or pi profile exists (400 API_PROFILE_SCOPE_REQUIRED otherwise), so the prompt never goes to a profile the chat is not on." }
          }
        }
      }
    }
  } */
  /* #swagger.responses[200] = { description: "Generated branch name" } */
  /* #swagger.responses[400] = { description: "Missing prompt, a provider that is not a routable harness, or (once named profiles exist) no apiProfile" } */
  /* #swagger.responses[409] = { description: "The named API profile does not exist or cannot run as configured" } */
  /* #swagger.responses[500] = { description: "Failed to generate branch name" } */
  const { prompt, provider, apiProfile } = req.body;
  if (!prompt) return res.status(400).json({ error: "prompt is required" });
  if (apiProfile !== undefined && typeof apiProfile !== "string") return res.status(400).json({ error: "apiProfile must be a string" });
  // Absent means Claude Code. A provider that is present but not one a chat
  // can run on is refused rather than read as absent, which would send the
  // prompt with Claude Code's settings instead of that chat's.
  if (provider !== undefined && !isRoutableProvider(provider)) return res.status(400).json({ error: "Unknown provider" });

  // The prompt is the new chat's, so it goes where that chat's turns will go:
  // its engine and API profile. Once named profiles exist a request that names
  // no profile is refused (a tab running an older bundle), never sent on the
  // active profile, which may not be the one the chat is created on.
  const profile = typeof apiProfile === "string" && apiProfile.trim() ? apiProfile.trim() : undefined;
  if (!profile && hasNamedHarnessProfiles()) {
    return res.status(400).json({
      error: "Named API profiles exist, so the branch name needs the new chat's apiProfile. Reload the page if this persists.",
      code: "API_PROFILE_SCOPE_REQUIRED",
    });
  }
  let settings: EffectiveSettings;
  try {
    settings = resolveEffectiveSettings({ kind: "new-chat", provider, ...(profile && { profile }) });
  } catch (err) {
    const refusal = apiProfileRefusal(err);
    if (refusal) return res.status(409).json({ error: refusal.message, code: refusal.code });
    if (err instanceof SettingsUnreadableError) return res.status(503).json({ error: err.message, code: err.code });
    throw err;
  }

  try {
    const branchName = await generateBranchName(prompt, settings);
    if (!branchName) {
      return res.status(500).json({ error: "Failed to generate branch name" });
    }
    res.json({ branchName });
  } catch (err: any) {
    res.status(500).json({ error: "Failed to generate branch name", details: err.message });
  }
});

/**
 * Every worktree an unarchived card works in, grouped by repository, with the
 * cards attached to their directory and each branch's GitHub PR — the Git
 * page. Idle worktrees are not listed. PR data degrades to absent (with a per-repo `prError`) rather
 * than failing the response.
 */
gitRouter.get("/overview", async (req, res) => {
  // #swagger.tags = ['Git']
  // #swagger.summary = 'Worktrees, branches and PRs of active cards'
  // #swagger.description = 'One row per worktree (keyed on its directory) that an unarchived card has a member chat in, grouped by repository; worktrees with no such chat, the main checkout included, are omitted. Each row lists the open cards working in that directory and, for GitHub remotes, the branch\'s pull request.'
  /* #swagger.parameters['refresh'] = { in: 'query', type: 'string', description: 'When "true", refetch PR data the 90s cache would otherwise serve (entries younger than 10s are still reused).' } */
  /* #swagger.responses[200] = { description: "{ repos: [{ repoPath, name, rows: [{ cwd, branch, isMain, pr?, cardIds }], prError? }], generatedAt }" } */
  try {
    res.json(await buildGitOverview({ force: req.query.refresh === "true" }));
  } catch (err: any) {
    res.status(500).json({ error: "Failed to build git overview", details: err.message });
  }
});

/**
 * The PRs tab of a chat's git view: one deduplicated list of the PRs of
 * `folder`'s branch and — with a `chatId` — the PRs the chat's transcript
 * names, its git trail and its card's other chats', plus the live branch's
 * status. The same cached lookup as the overview; failures degrade to a
 * status and `prError`, and never hide a PR the chats' own records name.
 */
gitRouter.get("/prs", async (req, res) => {
  // #swagger.tags = ['Git']
  // #swagger.summary = "PRs of a chat and its card, as one list"
  // #swagger.description = "One deduplicated list (prs; open/draft first, then most recently updated) of every PR from the branch checked out in folder and, with chatId, the PRs the chat's transcript names (PR links), its git trail, and the same for its card's other chats. A linked PR GitHub could not be asked about is listed with state unknown. current is the status of folder's live branch: its PR (open preferred; closed/merged when its head is the local HEAD, or when the chat's own links or trail name it) or the reason it has none (not_git, not_github, detached, default_branch, no_pr, error)."
  /* #swagger.parameters['folder'] = { in: 'query', required: true, type: 'string', description: 'Absolute path of the chat directory. A directory that no longer exists answers status not_git rather than 400.' } */
  /* #swagger.parameters['chatId'] = { in: 'query', type: 'string', description: 'The chat, to include its card\'s other directories. Omitted for a chat not yet created.' } */
  /* #swagger.parameters['refresh'] = { in: 'query', type: 'string', description: 'When "true", refetch PR data the 90s cache would otherwise serve (entries younger than 10s are reused; waits at most 5s).' } */
  /* #swagger.responses[200] = { description: "{ current: { folder, cwd?, repoName?, branch?, status, pr?, prError? }, prs: [ChatPr], generatedAt }" } */
  /* #swagger.responses[400] = { description: "Missing or relative folder" } */
  const folder = req.query.folder;
  if (typeof folder !== "string" || !folder || !isAbsolute(folder) || folder.includes("\0")) {
    return res.status(400).json({ error: "folder query param must be an absolute path" });
  }
  const chatId = typeof req.query.chatId === "string" && req.query.chatId ? req.query.chatId : undefined;
  try {
    res.json(await buildChatPrs({ folder, chatId, force: req.query.refresh === "true" }));
  } catch (err: any) {
    res.status(500).json({ error: "Failed to look up PRs", details: err.message });
  }
});
