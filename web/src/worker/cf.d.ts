/**
 * Cloudflare Workers 运行时的最小类型声明。
 * 不引 @cloudflare/workers-types（避免为两个全局类型拉一整个依赖树），
 * 只声明本项目用到的：Durable Objects 命名空间/状态、WebSocketPair、
 * ResponseInit 的 webSocket 选项。
 */

interface DurableObjectStorage {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  deleteAll(): Promise<void>;
}

interface DurableObjectState {
  storage: DurableObjectStorage;
}

interface DurableObjectId {
  toString(): string;
}

interface DurableObjectStub {
  fetch(request: Request): Promise<Response>;
}

interface DurableObjectNamespace {
  idFromName(name: string): DurableObjectId;
  get(id: DurableObjectId): DurableObjectStub;
}

/** Workers 静态资源绑定（assets binding） */
interface Fetcher {
  fetch(input: Request | string, init?: RequestInit): Promise<Response>;
}

declare const WebSocketPair: { new (): { 0: WebSocket; 1: WebSocket } };

/** Workers 服务端 WebSocket：比 DOM 标准多一个 accept() */
interface WebSocketLike extends WebSocket {
  accept(): void;
}

interface ResponseInit {
  webSocket?: WebSocket;
}
