import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { DASHBOARD_URL, lockFile, redirectUri, SCOPES, tokenFile } from './config.js';
import { readJson, removeFile, withFileLock, writeJsonAtomic } from './fsutil.js';

// Sobrescrita só para os testes, que sobem um Spotify simulado.
const ACCOUNTS_BASE = process.env.SPOTIFY_MCP_ACCOUNTS_BASE ?? 'https://accounts.spotify.com';
const AUTHORIZE_URL = `${ACCOUNTS_BASE}/authorize`;
const TOKEN_URL = `${ACCOUNTS_BASE}/api/token`;
/** Renova antes de expirar para não mandar token vencido no meio de uma chamada. */
const EXPIRY_MARGIN_MS = 60_000;

export type AuthErrorKind = 'nao_autenticado' | 'reautenticar' | 'config_app' | 'temporario';

export class AuthError extends Error {
  constructor(
    message: string,
    readonly kind: AuthErrorKind,
  ) {
    super(message);
    this.name = 'AuthError';
  }
}

export interface StoredToken {
  client_id: string;
  access_token: string;
  refresh_token: string;
  /** epoch em ms */
  expires_at: number;
  scope: string;
  obtained_at: string;
}

interface TokenResponse {
  access_token: string;
  token_type: string;
  scope?: string;
  expires_in: number;
  refresh_token?: string;
}

export const loadToken = () => readJson<StoredToken>(tokenFile());
export const deleteToken = () => removeFile(tokenFile());

const NOT_LOGGED_IN = 'Spotify não autenticado. Chame a tool `login` (abre o navegador para autorizar).';

async function postToken(params: URLSearchParams): Promise<TokenResponse> {
  let res: Response;
  try {
    res = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params,
      signal: AbortSignal.timeout(20_000),
    });
  } catch (error) {
    throw new AuthError(`Falha de rede ao falar com accounts.spotify.com: ${(error as Error).message}`, 'temporario');
  }
  const text = await res.text();
  let body: Record<string, unknown> = {};
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // corpo não-JSON: cai na mensagem genérica abaixo
  }
  if (res.ok && typeof body.access_token === 'string') return body as unknown as TokenResponse;

  const code = typeof body.error === 'string' ? body.error : '';
  const desc = typeof body.error_description === 'string' ? body.error_description : text.slice(0, 200);
  if (code === 'invalid_grant') {
    throw new AuthError(`O Spotify recusou a autorização (${desc}). Faça login de novo com a tool \`login\`.`, 'reautenticar');
  }
  if (code === 'invalid_client') {
    throw new AuthError(
      `O Spotify recusou o app (invalid_client: ${desc}). Confira o Client ID em ${DASHBOARD_URL}; o login salvo foi mantido.`,
      'config_app',
    );
  }
  if (res.status === 429 || res.status >= 500) {
    throw new AuthError(`accounts.spotify.com indisponível (HTTP ${res.status}). Tente de novo em instantes.`, 'temporario');
  }
  throw new AuthError(`Falha no endpoint de token do Spotify (HTTP ${res.status} ${code}: ${desc}).`, 'config_app');
}

function toStored(clientId: string, r: TokenResponse, previous?: StoredToken): StoredToken {
  const refresh = r.refresh_token ?? previous?.refresh_token;
  if (!refresh) throw new AuthError('O Spotify não devolveu refresh token. Faça login de novo.', 'reautenticar');
  return {
    client_id: clientId,
    access_token: r.access_token,
    refresh_token: refresh,
    expires_at: Date.now() + r.expires_in * 1000,
    scope: r.scope ?? previous?.scope ?? '',
    obtained_at: new Date().toISOString(),
  };
}

let inflightRefresh: Promise<string> | null = null;

/**
 * Devolve um access token válido. `rejected` é o token que a API acabou de recusar com 401:
 * força a renovação, a não ser que outro processo já tenha gravado um token diferente.
 * O refresh token do Spotify é rotativo (o antigo deixa de valer), por isso a renovação
 * acontece sob trava de arquivo e relendo o disco, já que vários processos podem compartilhar o login.
 */
export async function getAccessToken(rejected?: string): Promise<string> {
  const current = await loadToken();
  if (!current) throw new AuthError(NOT_LOGGED_IN, 'nao_autenticado');
  if (current.access_token !== rejected && current.expires_at - Date.now() > EXPIRY_MARGIN_MS) return current.access_token;

  inflightRefresh ??= refreshUnderLock(rejected).finally(() => {
    inflightRefresh = null;
  });
  return inflightRefresh;
}

function refreshUnderLock(rejected?: string): Promise<string> {
  return withFileLock(lockFile(), async () => {
    const token = await loadToken();
    if (!token) throw new AuthError(NOT_LOGGED_IN, 'nao_autenticado');
    if (token.access_token !== rejected && token.expires_at - Date.now() > EXPIRY_MARGIN_MS) return token.access_token;
    try {
      const response = await postToken(
        new URLSearchParams({ grant_type: 'refresh_token', refresh_token: token.refresh_token, client_id: token.client_id }),
      );
      const updated = toStored(token.client_id, response, token);
      await writeJsonAtomic(tokenFile(), updated);
      return updated.access_token;
    } catch (error) {
      if (error instanceof AuthError && error.kind === 'reautenticar') await deleteToken();
      throw error;
    }
  });
}

const base64url = (buf: Buffer) => buf.toString('base64url');

export function openBrowser(url: string): void {
  const [cmd, args] =
    process.platform === 'win32'
      ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
      : process.platform === 'darwin'
        ? ['open', [url]]
        : ['xdg-open', [url]];
  // stdio ignorado: no modo MCP o stdout é o canal JSON-RPC.
  const child = spawn(cmd, args as string[], { stdio: 'ignore', detached: true, windowsHide: true });
  child.on('error', (error) => console.error(`[spotify-mcp] não abri o navegador: ${error.message}`));
  child.unref();
}

const PAGE = (title: string, body: string) =>
  `<!doctype html><html lang="pt-BR"><meta charset="utf-8"><title>${title}</title>` +
  `<body style="font-family:system-ui,sans-serif;max-width:36rem;margin:4rem auto;line-height:1.5">` +
  `<h1 style="font-size:1.4rem">${title}</h1><p>${body}</p></body></html>`;

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export interface LoginOptions {
  clientId: string;
  timeoutMs: number;
  openBrowser: boolean;
  /** Recebe a URL de autorização assim que o listener local está de pé. */
  onAuthorizeUrl?: (url: string) => void;
  signal?: AbortSignal;
}

export interface LoginResult {
  token: StoredToken;
  redirect_uri: string;
  authorize_url: string;
}

function listen(server: http.Server, host: string, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve((server.address() as AddressInfo).port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

let inflightLogin: Promise<LoginResult> | null = null;
const loginAborters = new Set<AbortController>();

/** Encerra logins pendentes (usado quando a conexão MCP fecha, para o processo poder sair). */
export function cancelPendingLogins(): void {
  for (const controller of loginAborters) controller.abort(new Error('Login cancelado: o servidor MCP foi encerrado.'));
}

export function login(options: LoginOptions): Promise<LoginResult> {
  inflightLogin ??= runLogin(options).finally(() => {
    inflightLogin = null;
  });
  return inflightLogin;
}

async function runLogin(options: LoginOptions): Promise<LoginResult> {
  const configured = redirectUri();
  const host = configured.hostname.replace(/^\[|\]$/g, '');
  const verifier = base64url(randomBytes(64));
  const challenge = base64url(createHash('sha256').update(verifier).digest());
  const state = base64url(randomBytes(24));

  const controller = new AbortController();
  loginAborters.add(controller);
  const onExternalAbort = () => controller.abort(options.signal?.reason);
  options.signal?.addEventListener('abort', onExternalAbort, { once: true });
  if (options.signal?.aborted) onExternalAbort();

  let settle!: { resolve: (code: string) => void; reject: (error: Error) => void };
  const codePromise = new Promise<string>((resolve, reject) => {
    settle = { resolve, reject };
  });

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
    if (url.pathname !== configured.pathname) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Não encontrado');
      return;
    }
    // state diferente pode ser outra aba ou outra página tentando injetar código: ignora e segue esperando.
    if (url.searchParams.get('state') !== state) {
      res
        .writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' })
        .end(PAGE('Requisição ignorada', 'O parâmetro state não confere com o login em andamento.'));
      return;
    }
    const error = url.searchParams.get('error');
    const code = url.searchParams.get('code');
    if (error || !code) {
      const reason = error ?? 'resposta sem código';
      res
        .writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' })
        .end(PAGE('Login não concluído', `O Spotify respondeu: ${escapeHtml(reason)}. Você pode fechar esta aba.`));
      settle.reject(
        new AuthError(
          reason === 'access_denied' ? 'Autorização negada no Spotify.' : `O Spotify devolveu erro na autorização: ${reason}.`,
          'nao_autenticado',
        ),
      );
      return;
    }
    res
      .writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      .end(PAGE('Spotify conectado', 'Login concluído. Pode fechar esta aba e voltar ao assistente.'));
    settle.resolve(code);
  });

  let timer: NodeJS.Timeout | undefined;
  try {
    let port: number;
    try {
      port = await listen(server, host, Number(configured.port));
    } catch (error) {
      if ((error as { code?: string }).code !== 'EADDRINUSE') throw error;
      // Porta ocupada: com PKCE o Spotify aceita qualquer porta de loopback se o caminho bater.
      port = await listen(server, host, 0);
    }

    const redirect = new URL(configured.href);
    redirect.port = String(port);
    const authorize = new URL(AUTHORIZE_URL);
    authorize.search = new URLSearchParams({
      client_id: options.clientId,
      response_type: 'code',
      redirect_uri: redirect.href,
      state,
      scope: SCOPES.join(' '),
      code_challenge_method: 'S256',
      code_challenge: challenge,
    }).toString();

    timer = setTimeout(() => {
      settle.reject(
        new AuthError(
          [
            `Tempo esgotado (${Math.round(options.timeoutMs / 1000)} s) esperando a autorização no navegador.`,
            `Se o Spotify mostrou "INVALID_CLIENT: Invalid redirect URI", cadastre ${configured.href} em Redirect URIs do app (${DASHBOARD_URL}).`,
            `URL de autorização: ${authorize.href}`,
          ].join('\n'),
          'nao_autenticado',
        ),
      );
    }, options.timeoutMs);
    if (controller.signal.aborted) settle.reject(controller.signal.reason as Error);
    controller.signal.addEventListener('abort', () => settle.reject(controller.signal.reason as Error), { once: true });

    options.onAuthorizeUrl?.(authorize.href);
    if (options.openBrowser) openBrowser(authorize.href);
    const code = await codePromise;
    const response = await postToken(
      new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirect.href,
        client_id: options.clientId,
        code_verifier: verifier,
      }),
    );
    const token = toStored(options.clientId, response);
    await withFileLock(lockFile(), () => writeJsonAtomic(tokenFile(), token));
    return { token, redirect_uri: redirect.href, authorize_url: authorize.href };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onExternalAbort);
    loginAborters.delete(controller);
    server.close();
    server.closeAllConnections();
  }
}
