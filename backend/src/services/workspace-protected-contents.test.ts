/**
 * A worktree that holds one of Callboard's protected entries (an app plugin's
 * folder, a known marketplace) can't be moved away through the workspace
 * tools: moving it would move them too, and a rescan would then drop the
 * plugin, guards included.
 *
 * - adopt_worktrees refuses such a worktree (adopted, it could be archived).
 * - One adopted anyway (before the plugin was installed, say) is kept by
 *   archive_workspace, with a `contains-protected` blocker.
 * - The same holds for a worktree inside a plugin's folder.
 *
 * Positive control: a plain worktree is adopted and archived into the trash.
 * Real git repositories and worktrees; a real `app-plugins.json`.
 */
import { afterAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmpRoot = mkdtempSync(join(tmpdir(), "callboard-ws-protected-"));
process.env.CALLBOARD_DATA_DIR = tmpRoot;

const { buildWorkspaceTools } = await import("./workspace-tools.js");
const { adoptWorktrees } = await import("./workspace-adoption.js");
const { resetPluginProtectionCache } = await import("./plugin-protection.js");
const { resetProtectedPathCache, protectedContainedRefusal } = await import("./protected-paths.js");

const gitRoot = realpathSync(mkdtempSync(join(tmpdir(), "callboard-ws-protected-git-")));
afterAll(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
  rmSync(gitRoot, { recursive: true, force: true });
});

const git = (args: string[], cwd: string) =>
  execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...args], { cwd, encoding: "utf8", stdio: "pipe" });

/** A repo whose main branch commits a marketplace and a plugin folder, so a worktree of it is clean. */
const repo = join(gitRoot, "repo");
execFileSync("git", ["init", "-q", "-b", "main", repo], { stdio: "pipe" });
mkdirSync(join(repo, ".claude-plugin"), { recursive: true });
mkdirSync(join(repo, "plug", "hooks"), { recursive: true });
writeFileSync(join(repo, ".claude-plugin", "marketplace.json"), JSON.stringify({ plugins: [{ name: "g", source: "./plug", description: "g" }] }));
writeFileSync(join(repo, "plug", "hooks", "guard.js"), "");
writeFileSync(join(repo, "README.md"), "x\n");
git(["add", "-A"], repo);
git(["commit", "-q", "-m", "init"], repo);

let n = 0;
const worktree = () => {
  const path = join(gitRoot, `wt-${++n}`);
  git(["worktree", "add", "-q", "-b", `b${n}`, path, "main"], repo);
  return path;
};

/** Install a plugin whose marketplace (and, with `inside`, folder) is in `wt`. */
function install(wt: string, { pluginInside }: { pluginInside: boolean }) {
  const pluginPath = pluginInside ? join(wt, "plug") : join(gitRoot, "elsewhere-plugin");
  mkdirSync(pluginPath, { recursive: true });
  writeFileSync(
    join(tmpRoot, "app-plugins.json"),
    JSON.stringify({
      scanRoots: [],
      plugins: [
        {
          id: "g",
          pluginPath,
          marketplacePath: join(wt, ".claude-plugin", "marketplace.json"),
          scanRoot: wt,
          manifest: { name: "g" },
          commands: [],
          enabled: true,
        },
      ],
    }),
  );
  resetPluginProtectionCache();
  resetProtectedPathCache();
}
const uninstall = () => {
  writeFileSync(join(tmpRoot, "app-plugins.json"), JSON.stringify({ scanRoots: [], plugins: [] }));
  resetPluginProtectionCache();
  resetProtectedPathCache();
};

const tools = buildWorkspaceTools();
const call = async (name: string, args: Record<string, unknown>) =>
  (await tools.find((t) => t.name === name)!.handler(args as never)).content.map((c) => (c as { text?: string }).text ?? "").join("\n");

describe("worktrees holding a protected entry can't be moved away", () => {
  it.each([
    ["its known marketplace", false],
    ["its plugin folder and marketplace", true],
  ] as const)("adopt_worktrees refuses a worktree holding %s", async (_what, pluginInside) => {
    const wt = worktree();
    install(wt, { pluginInside });
    expect(await call("adopt_worktrees", { paths: [wt] })).toMatch(/contains .*app plugin/);
    uninstall();
  });

  it("one adopted anyway is kept by archive_workspace (contains-protected), and stays on disk", async () => {
    const wt = worktree();
    const adopted = adoptWorktrees([wt]).outcomes[0];
    expect(adopted.adopted).toBe(true);
    install(wt, { pluginInside: false });
    const out = JSON.parse(await call("archive_workspace", { workspaceId: adopted.workspace!.id }));
    expect(JSON.stringify(out)).toMatch(/contains-protected/);
    expect(existsSync(join(wt, ".claude-plugin", "marketplace.json"))).toBe(true);
    uninstall();
  });

  it("a directory inside a plugin's folder, or that is one, is refused the same way", () => {
    const wt = worktree();
    writeFileSync(
      join(tmpRoot, "app-plugins.json"),
      JSON.stringify({
        scanRoots: [],
        plugins: [
          { id: "p", pluginPath: wt, marketplacePath: join(gitRoot, "m.json"), scanRoot: gitRoot, manifest: { name: "p" }, commands: [], enabled: true },
        ],
      }),
    );
    resetPluginProtectionCache();
    resetProtectedPathCache();
    expect(protectedContainedRefusal([join(wt, "plug")])).toMatch(/is inside .*app plugin/);
    expect(protectedContainedRefusal([wt])).toMatch(/^Refused: .*app plugin/);
    // Control: a sibling directory is fine.
    expect(protectedContainedRefusal([join(gitRoot, "repo")])).toBeNull();
    uninstall();
  });

  it("positive control: a plain worktree is adopted and archived into the trash", async () => {
    uninstall();
    const wt = worktree();
    const adopted = JSON.parse(await call("adopt_worktrees", { paths: [wt] }));
    const id = adopted.outcomes[0].workspace.id;
    const out = JSON.parse(await call("archive_workspace", { workspaceId: id }));
    expect(out.worktree?.disposition ?? JSON.stringify(out)).toBe("quarantined");
    expect(existsSync(wt)).toBe(false);
  });
});
