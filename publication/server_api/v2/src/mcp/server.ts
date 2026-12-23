import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { config } from '../config';
import { API_VERSION, MAX_BATCH_QUERIES } from '../constants';
import { MethodNotAllowedError, TimeoutError, ValidationError } from '../errors';
import { chargeRateLimit } from '../security/rate-limiter';
import { untilRequestDeadline, withRequestDeadline } from '../security/request-deadline';
import { withoutBlankValues } from '../validators';
import { handleToolCall, tools } from './tools';

/**
 * The instant every tool call of one MCP POST must finish its database work by — the same
 * REQUEST_TIMEOUT_MS a REST request gets (RCX-116). null when the deadline is disabled (0).
 */
function mcpDeadline(): number | null {
  return config.REQUEST_TIMEOUT_MS > 0 ? Date.now() + config.REQUEST_TIMEOUT_MS : null;
}

/**
 * Run tool calls ONE AT A TIME, in arrival order. The SDK dispatches every message of a
 * JSON-RPC batch without awaiting the previous one, so a 20-message POST was 20 concurrent
 * reads holding up to 20 pooled connections (RCX-116). One HTTP request now holds at most
 * one connection at a time, like a REST request. A failed call does not stall the queue.
 */
function serialQueue(): <T>(task: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(task: () => Promise<T>): Promise<T> => {
    const run = tail.then(task);
    tail = run.catch(() => undefined);
    return run;
  };
}

function withDeadline<T>(deadline: number | null, task: () => Promise<T>): Promise<T> {
  return deadline === null ? task() : withRequestDeadline(deadline, task);
}

/**
 * One per-request server. Every tool call runs (a) after the previous one of the same
 * request has finished and (b) inside the request's deadline scope, so db/pool.ts bounds
 * each statement by what is left of it and refuses one past it — the MCP door no longer
 * has only the per-statement limit (RCX-116). The default deadline is the configured one:
 * a caller that forgets to pass it gets the bound, never its absence.
 */
export function createMcpServer(deadline: number | null = mcpDeadline()): McpServer {
  const server = new McpServer({
    name: 'dedalo-publication-api',
    version: API_VERSION,
  });
  const serially = serialQueue();

  for (const tool of tools) {
    // Dispatch through handleToolCall — the same entry point the tests drive — so a
    // tool failure comes back as a readable error result, and there is exactly one
    // invocation path to reason about (it used to call tool.handler directly, leaving
    // production and tests on different paths, with prod missing the error wrapping).
    server.registerTool(tool.name, {
      description: tool.description,
      inputSchema: tool.inputSchema,
    }, async (args) => serially(() => withDeadline(deadline, () => handleToolCall(tool.name, args as Record<string, unknown>))));
  }

  return server;
}

/**
 * Only POST reaches the transport (RCX-117). The service is STATELESS, so there is no
 * session for a GET to listen on nor for a DELETE to end — and the SDK answered a GET with
 * a standalone `text/event-stream` that never ends, plus a 15 s keep-alive interval rooting
 * a fresh McpServer for the life of the process. Refused here, before any server is built.
 */
function assertPost(req: Request): void {
  if (req.method !== 'POST') {
    throw new MethodNotAllowedError(req.method, ['POST']);
  }
}

/**
 * The JSON-RPC body, parsed ONCE here so it can be counted, then handed to the transport
 * (`parsedBody`) instead of being parsed again. Unparseable → undefined, and the transport
 * reads the original body itself and answers its own JSON-RPC parse error.
 */
async function readJsonRpcBody(req: Request): Promise<unknown> {
  // SEC7-178: bound the MCP body read by the active request deadline and rethrow TimeoutError.
  const raw = await untilRequestDeadline(req.clone().text(), () => {
    throw new TimeoutError();
  });
  try {
    return withoutBlankArguments(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

/**
 * The empty-value rule (validators.ts withoutBlankValues, RCZ-202), applied to each tools/call
 * BEFORE the SDK sees it (RDA-421): the SDK coerces the arguments itself, so by the time
 * tools.ts parsed them `"limit": ""` was already 0 — a count-only answer over a table with rows.
 */
function withoutBlankArguments(body: unknown): unknown {
  if (Array.isArray(body)) return body.map(withoutBlankArguments);
  const { method, params } = (body ?? {}) as { method?: unknown; params?: { arguments?: unknown } | null };
  if (method !== 'tools/call' || typeof params !== 'object' || params === null) return body;
  return { ...(body as object), params: { ...params, arguments: withoutBlankValues(params.arguments) } };
}

/**
 * An MCP POST may carry a JSON-RPC BATCH: one HTTP request, many tool calls. It is charged
 * like /batch (RCX-116): at most MAX_BATCH_QUERIES messages (the SDK's own cap is 100), and
 * one rate-limit token per message — routeRequest already spent the first, so the rest is
 * charged here, up front, before any call runs. N messages cost what N requests cost.
 */
function chargeJsonRpcMessages(req: Request, body: unknown): void {
  const messages = Array.isArray(body) ? body.length : 1;
  if (messages > MAX_BATCH_QUERIES) {
    throw new ValidationError(
      `A JSON-RPC batch may carry at most ${MAX_BATCH_QUERIES} messages; this one carries ${messages}`,
    );
  }
  chargeRateLimit(req, messages - 1);
}

/**
 * MCP is served STATELESSLY: a fresh server + transport per request. Every tool here
 * is an independent read against the published database — there is no session state
 * worth keeping, so there is no reason to pay for one. (The previous code cached ONE
 * transport for the whole process while also generating session ids, which is a
 * contradiction: concurrent clients shared a single transport and its session, and
 * nothing ever closed it.)
 *
 * The server is closed when the RESPONSE STREAM ENDS, not when handleRequest returns:
 * the reply is served as `text/event-stream`, so handleRequest resolves once the
 * headers are out, while the JSON-RPC result is still being written. Closing at that
 * point truncates the body — the client gets a 200 with nothing in it. It is ALSO closed
 * when the client goes away first (stream cancel, request abort): ending only on a flush
 * that never comes is how a per-request server outlives its request (RCX-117).
 */
export async function handleMcpRequest(req: Request): Promise<Response> {
  assertPost(req);
  const parsedBody = await readJsonRpcBody(req);
  chargeJsonRpcMessages(req, parsedBody);

  const server = createMcpServer();
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
  });

  await server.connect(transport);

  let response: Response;
  try {
    response = await transport.handleRequest(req, parsedBody === undefined ? undefined : { parsedBody });
  } catch (error) {
    await closeQuietly(server);
    throw error;
  }

  if (!response.body) {
    await closeQuietly(server);
    return response;
  }

  return new Response(closeWhenDone(response.body, server, req.signal), {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

/** What closeWhenDone needs of a server: only that it can be closed. */
export interface Closable {
  close(): Promise<void>;
}

/**
 * The response body, re-served so that the per-request server is closed EXACTLY ONCE on
 * whichever comes first: the stream ending (or failing), the reader cancelling it, or the
 * request being aborted by the client (RCX-117).
 */
export function closeWhenDone(body: ReadableStream<Uint8Array>, server: Closable, signal: AbortSignal): ReadableStream<Uint8Array> {
  let closed = false;
  const close = (): void => {
    if (closed) return;
    closed = true;
    signal.removeEventListener('abort', close);
    void closeQuietly(server);
  };
  if (signal.aborted) close();
  else signal.addEventListener('abort', close, { once: true });

  const reader = body.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
          close();
          return;
        }
        controller.enqueue(value);
      } catch (error) {
        controller.error(error);
        close();
      }
    },
    cancel(reason) {
      close();
      return reader.cancel(reason);
    },
  });
}

/**
 * Tear down a per-request server. Teardown is best-effort by contract: the client
 * already has its answer, and a failure to close must not turn a served response
 * into an error. Reported, never swallowed silently.
 */
async function closeQuietly(server: Closable): Promise<void> {
  try {
    await server.close();
  } catch (error) {
    console.warn('[mcp] failed to close the per-request server:', error);
  }
}
