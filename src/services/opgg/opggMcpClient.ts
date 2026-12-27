import { OPGG_CLIENT_APP } from '../../config/constants.js';
import { AppError, ProviderUnavailableError } from '../../utils/errors.js';
import { parseOpggToolOutput, type OpggRecord } from './opggParser.js';

const PROTOCOL_VERSION = '2025-06-18';

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: string | number | null;
  result?: unknown;
  error?: { code?: number; message?: string };
}

interface RpcHttpResult {
  status: number;
  sessionId: string | null;
  messages: JsonRpcMessage[];
}

export interface OpggToolResult {
  data: OpggRecord;
  sourceUrl: string | null;
}

export interface OpggMcpClientOptions {
  endpoint: string;
  clientApp?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/** Error devuelto por la herramienta MCP (por ejemplo, campeón sin datos). */
export class OpggToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OpggToolError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseRpcMessages(text: string, contentType: string): JsonRpcMessage[] {
  if (text.trim().length === 0) return [];

  if (contentType.toLowerCase().includes('text/event-stream')) {
    const messages: JsonRpcMessage[] = [];
    for (const block of text.split(/\r?\n\r?\n/)) {
      const data = block
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart())
        .join('\n')
        .trim();
      if (data.length === 0 || data === '[DONE]') continue;
      try {
        const parsed: unknown = JSON.parse(data);
        if (Array.isArray(parsed)) {
          for (const mensaje of parsed) if (isRecord(mensaje)) messages.push(mensaje as JsonRpcMessage);
        } else if (isRecord(parsed)) {
          messages.push(parsed as JsonRpcMessage);
        }
      } catch {
        // Algunos servidores MCP envían eventos keep-alive que no son JSON.
      }
    }
    return messages;
  }

  const parsed: unknown = JSON.parse(text);
  if (Array.isArray(parsed)) {
    return parsed.filter(isRecord) as JsonRpcMessage[];
  }
  if (isRecord(parsed)) return [parsed as JsonRpcMessage];
  throw new Error('Respuesta JSON-RPC inesperada.');
}

function cleanSourceUrl(text: string): string | null {
  const match = /https?:\/\/[^\s<>]+/i.exec(text);
  if (!match) return null;
  try {
    const url = new URL(match[0].replace(/[).,;]+$/, ''));
    for (const key of [...url.searchParams.keys()]) {
      if (key.startsWith('utm_')) url.searchParams.delete(key);
    }
    return url.toString();
  } catch {
    return null;
  }
}

/**
 * Cliente mínimo del servidor MCP público de OP.GG (transporte Streamable HTTP).
 * Cada llamada abre una sesión, ejecuta la herramienta y cierra la sesión.
 * No usa el SDK de MCP para no arrastrar dependencias que el bot no necesita.
 */
export class OpggMcpClient {
  private readonly endpoint: string;
  private readonly clientApp: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: OpggMcpClientOptions) {
    this.endpoint = options.endpoint;
    this.clientApp = options.clientApp ?? OPGG_CLIENT_APP;
    this.timeoutMs = options.timeoutMs ?? 25_000;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<OpggToolResult> {
    let sessionId: string | null = null;
    let protocolVersion = PROTOCOL_VERSION;

    try {
      const init = await this.post(
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: PROTOCOL_VERSION,
            capabilities: {},
            clientInfo: { name: 'lol-friends-bot', version: '1.0.0' },
          },
        },
        null,
      );
      const initMessage = init.messages.find((mensaje) => mensaje.id === 1) ?? init.messages[0];
      if (!initMessage || initMessage.error || !isRecord(initMessage.result)) {
        throw new Error(`initialize falló: ${initMessage?.error?.message ?? 'sin resultado'}`);
      }
      if (typeof initMessage.result.protocolVersion === 'string') {
        protocolVersion = initMessage.result.protocolVersion;
      }
      sessionId = init.sessionId;

      const notification = await this.post(
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        sessionId,
        protocolVersion,
      );
      if (notification.status >= 400) {
        throw new Error(`notifications/initialized respondió HTTP ${notification.status}`);
      }

      const response = await this.post(
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name, arguments: { ...args, client_app: this.clientApp } },
        },
        sessionId,
        protocolVersion,
      );

      const mensaje =
        response.messages.find((candidate) => candidate.id === 2) ??
        response.messages.find((candidate) => candidate.result !== undefined || candidate.error !== undefined);
      if (!mensaje) throw new Error('tools/call no devolvió ninguna respuesta JSON-RPC.');
      if (mensaje.error) {
        throw new Error(`tools/call falló (${mensaje.error.code ?? '?'}): ${mensaje.error.message ?? 'error'}`);
      }
      if (!isRecord(mensaje.result)) throw new Error('tools/call devolvió un resultado inválido.');

      const content = Array.isArray(mensaje.result.content) ? mensaje.result.content : [];
      const textos = content
        .filter(isRecord)
        .map((entrada) => (typeof entrada.text === 'string' ? entrada.text : null))
        .filter((text): text is string => text !== null && text.length > 0);

      if (mensaje.result.isError === true) {
        throw new OpggToolError(textos.join(' ').slice(0, 500) || 'OP.GG devolvió un error sin detalle.');
      }

      const dataText = textos.find((text) => {
        const first = text.trimStart();
        return first.startsWith('class ') || first.startsWith('{');
      });
      if (!dataText) throw new Error('OP.GG no devolvió datos parseables en el contenido.');

      const data = parseOpggToolOutput(dataText);
      const urlText = textos.find((text) => /https?:\/\/op\.gg\//i.test(text));
      return { data, sourceUrl: urlText ? cleanSourceUrl(urlText) : null };
    } catch (error) {
      if (error instanceof AppError || error instanceof OpggToolError) throw error;
      throw new ProviderUnavailableError(undefined, { cause: error });
    } finally {
      if (sessionId) await this.closeSession(sessionId, protocolVersion);
    }
  }

  private async post(
    body: Record<string, unknown>,
    sessionId: string | null,
    protocolVersion?: string,
  ): Promise<RpcHttpResult> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'User-Agent': this.clientApp,
    };
    if (sessionId) headers['mcp-session-id'] = sessionId;
    if (protocolVersion) headers['mcp-protocol-version'] = protocolVersion;

    const response = await this.fetchImpl(this.endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`OP.GG MCP respondió HTTP ${response.status}: ${text.slice(0, 200)}`);
    }

    return {
      status: response.status,
      sessionId: response.headers.get('mcp-session-id'),
      messages: parseRpcMessages(text, response.headers.get('content-type') ?? ''),
    };
  }

  private async closeSession(sessionId: string, protocolVersion: string): Promise<void> {
    try {
      await this.fetchImpl(this.endpoint, {
        method: 'DELETE',
        headers: {
          'mcp-session-id': sessionId,
          'mcp-protocol-version': protocolVersion,
          'User-Agent': this.clientApp,
        },
        signal: AbortSignal.timeout(2_000),
      });
    } catch {
      // Cerrar la sesión es cortesía; no debe afectar la respuesta al usuario.
    }
  }
}
