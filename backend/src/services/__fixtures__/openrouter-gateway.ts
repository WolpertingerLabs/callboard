/**
 * Real HTTP servers standing in for OpenRouter, so a test can say exactly which
 * `Authorization` value reached which host and path. Everything under `/models`
 * is answered from the tables a test fills in; anything else is a 404.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface GatewayRequest {
  /** Which gateway: the name it was started with. */
  host: string;
  /** Path and query. */
  path: string;
  /** The raw header, or undefined when none was sent. */
  authorization: string | undefined;
}

export type GatewayHandler = (req: IncomingMessage, res: ServerResponse) => void;

/** A model entry as `/models` lists it. */
export function rawModel(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { id, name: id, supported_parameters: ["tools"], pricing: { prompt: "0.000001", completion: "0.000002" }, context_length: 1000, ...extra };
}

export const json = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void => {
  res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(body));
};

export class FakeGateway {
  private server?: Server;
  /** The public list, whatever the query. */
  publicModels: Record<string, unknown>[] = [];
  /** By query string (`""`, `"?output_modalities=speech"`): overrides {@link publicModels}. */
  publicByQuery: Record<string, Record<string, unknown>[]> = {};
  /** `/models/user` per bearer key, then per query string. An unknown key is a 401. */
  keys: Record<string, Record<string, Record<string, unknown>[]>> = {};
  /** Answers `/models/user` instead of {@link keys}. */
  onUser?: GatewayHandler;
  /** Answers the public `/models` instead. */
  onPublic?: GatewayHandler;
  /** Answers `/audio/speech/models` instead of {@link speech}. */
  onSpeech?: GatewayHandler;
  /** The voice requests received, with their parsed bodies. Speech answers mp3, the rest a transcript. */
  posts: { path: string; authorization: string | undefined; body: Record<string, unknown> }[] = [];
  /** Answers every GET, whatever its path. */
  onRequest?: GatewayHandler;
  /** Answers every POST instead, once its body has been read. */
  onPost?: GatewayHandler;
  /** `/audio/speech/models`. */
  speech: Record<string, unknown>[] = [];

  constructor(
    readonly name: string,
    private readonly log: GatewayRequest[],
  ) {}

  async start(): Promise<this> {
    this.server = createServer((req, res) => this.handle(req, res));
    await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
    return this;
  }

  get origin(): string {
    return `http://127.0.0.1:${(this.server!.address() as AddressInfo).port}`;
  }
  /** The OpenAI-style root. */
  get v1(): string {
    return `${this.origin}/api/v1`;
  }

  reset(): void {
    this.publicModels = [];
    this.publicByQuery = {};
    this.keys = {};
    this.speech = [];
    this.posts = [];
    this.onUser = this.onPublic = this.onSpeech = this.onPost = this.onRequest = undefined;
  }

  stop(): void {
    this.server?.closeAllConnections();
    this.server?.close();
  }

  private handle(req: IncomingMessage, res: ServerResponse): void {
    const url = new URL(req.url!, this.origin);
    this.log.push({ host: this.name, path: url.pathname + url.search, authorization: req.headers.authorization });
    if (req.method === "POST") {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        this.posts.push({ path: url.pathname, authorization: req.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString()) });
        if (this.onPost) this.onPost(req, res);
        else if (url.pathname.endsWith("/speech")) res.writeHead(200, { "content-type": "audio/mpeg" }).end("ID3 sound");
        else json(res, 200, { text: "hello" });
      });
      return;
    }
    if (this.onRequest) return this.onRequest(req, res);
    if (url.pathname === "/api/v1/models" && this.onPublic) return this.onPublic(req, res);
    if (url.pathname === "/api/v1/models") return json(res, 200, { data: this.publicByQuery[url.search] ?? this.publicModels });
    if (url.pathname === "/api/v1/audio/speech/models" && this.onSpeech) return this.onSpeech(req, res);
    if (url.pathname === "/api/v1/audio/speech/models") return json(res, 200, { data: this.speech });
    if (url.pathname === "/api/v1/models/user") {
      if (this.onUser) return this.onUser(req, res);
      const lists = this.keys[req.headers.authorization?.replace(/^Bearer /, "") ?? ""];
      if (!lists) return json(res, 401, { error: { message: `no such key: ${req.headers.authorization}` } });
      return json(res, 200, { data: lists[url.search] ?? [] });
    }
    json(res, 404, { error: "not found" });
  }
}

/** Refuse, and record, any request that isn't to this machine: no test may reach the real OpenRouter. */
export function loopbackOnlyFetch(real: typeof fetch, refused: string[]): typeof fetch {
  return (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (new URL(url).hostname === "127.0.0.1") return real(input, init);
    refused.push(url);
    return Promise.reject(new TypeError("fetch failed"));
  };
}
