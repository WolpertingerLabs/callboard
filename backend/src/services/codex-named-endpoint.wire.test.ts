/**
 * The real Codex CLI: a global `config.toml` that sets `openai_base_url`
 * redirects a native-mode turn (the stored ChatGPT login included), and the
 * command-line override a named profile passes (`pinNativeProvider`,
 * `nativeBaseUrl`) wins over it. Loopback stand-ins only; the endpoint the
 * override names is a stand-in too (in production it is the ChatGPT backend
 * or the profile's own), so nothing leaves the machine.
 */
import { expect, it } from "vitest";
import { Codex } from "@openai/codex-sdk";
import { createServer, type Server } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { translateCodexOptions } from "../agents/adapters/codex/optionsAdapter.js";
import { skipWithoutCodexCli } from "../__tests__/codex-cli.js";

function stub(hits: string[]): Server {
  return createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    if (req.method !== "POST") return void res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ models: [] }));
    req.resume();
    req.on("end", () => res.writeHead(400, { "Content-Type": "application/json" }).end(JSON.stringify({ error: { message: "loopback stop" } })));
  });
}
const listen = (s: Server) => new Promise<string>((r) => s.listen(0, "127.0.0.1", () => r(`http://127.0.0.1:${(s.address() as { port: number }).port}/v1`)));

it.skipIf(process.env.CODEX_SANDBOX_NETWORK_DISABLED === "1" || skipWithoutCodexCli("codex-named-endpoint.wire.test.ts"))(
  "a named profile's pinned endpoint beats a global config.toml redirect",
  async () => {
    const regularHits: string[] = [];
    const profileHits: string[] = [];
    const regular = stub(regularHits);
    const pinned = stub(profileHits);
    const home = await mkdtemp(tmpdir() + "/cb-codex-pin-");
    try {
      const [regularUrl, pinnedUrl] = await Promise.all([listen(regular), listen(pinned)]);
      await writeFile(home + "/config.toml", `openai_base_url = "${regularUrl}"\n`);
      const env = { PATH: process.env.PATH ?? "", HOME: home, CODEX_HOME: home, CODEX_API_KEY: "fake-key", OPENAI_BASE_URL: "" };
      const run = async (pin: boolean) => {
        const translated = translateCodexOptions({
          cwd: home,
          env,
          codex: { authMode: "subscription", model: "gpt-test", ...(pin && { pinNativeProvider: true, nativeBaseUrl: pinnedUrl, chatgptBaseUrl: pinnedUrl }) },
        });
        try {
          await new Codex(translated.codexOpts).startThread(translated.threadOptions).run("hello", { signal: AbortSignal.timeout(15000) });
        } catch {
          // the stand-ins answer 400; only where the request went matters
        }
      };
      // Control: without the pin, config.toml takes the turn.
      await run(false);
      expect(regularHits.some((h) => h.startsWith("POST"))).toBe(true);
      regularHits.length = 0;
      // With it, the turn goes to the pinned endpoint and nothing reaches the redirect.
      await run(true);
      expect(profileHits.some((h) => h.startsWith("POST"))).toBe(true);
      expect(regularHits).toEqual([]);
    } finally {
      regular.close();
      pinned.close();
      await rm(home, { recursive: true, force: true });
    }
  },
  60_000,
);
