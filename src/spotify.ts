import { getAccessToken } from './auth.js';
import { sleep } from './fsutil.js';

// Sobrescrita só para os testes, que sobem um Spotify simulado.
const API_BASE = process.env.SPOTIFY_MCP_API_BASE ?? 'https://api.spotify.com/v1';
const MAX_RATE_LIMIT_RETRIES = 3;
/** Espera maior que isso não cabe numa chamada de tool: devolve o erro com o tempo indicado. */
const MAX_RETRY_AFTER_S = 15;

export type Query = Record<string, string | number | boolean | undefined | null>;

export class SpotifyApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly reason?: string,
    readonly retryAfter?: number,
  ) {
    super(message);
    this.name = 'SpotifyApiError';
  }
}

interface SpotifyErrorBody {
  error?: { status?: number; message?: string; reason?: string } | string;
  error_description?: string;
}

async function readBody(res: Response): Promise<SpotifyErrorBody> {
  const text = await res.text().catch(() => '');
  try {
    return JSON.parse(text) as SpotifyErrorBody;
  } catch {
    return { error: { message: text.slice(0, 300) } };
  }
}

function retryAfterSeconds(res: Response): number | undefined {
  const value = Number(res.headers.get('Retry-After') ?? NaN);
  return Number.isFinite(value) && value >= 0 ? value : undefined;
}

function describe(status: number, body: SpotifyErrorBody, method: string, path: string): SpotifyApiError {
  const err = typeof body.error === 'object' ? body.error : { message: body.error_description ?? body.error };
  const message = err?.message ?? '';
  const reason = err && 'reason' in err ? err.reason : undefined;
  const isPlayer = path.startsWith('/me/player');
  const detail = [message, reason].filter(Boolean).join(' · ');

  switch (status) {
    case 400:
      return new SpotifyApiError(`Requisição recusada pelo Spotify (400): ${detail || 'parâmetros inválidos'}.`, status, reason);
    case 401:
      return new SpotifyApiError(
        'O Spotify recusou o token mesmo depois de renovar (401). Chame a tool `login` para autorizar de novo.',
        status,
        reason,
      );
    case 403: {
      const causes = isPlayer
        ? 'controle de reprodução exige Spotify Premium na conta logada, ou o dispositivo não aceita o comando'
        : 'a conta logada não está em User Management do app, o dono do app não tem Premium, ou falta um escopo (refaça o `login`)';
      return new SpotifyApiError(`Acesso negado pelo Spotify (403${detail ? `: ${detail}` : ''}). Causa provável: ${causes}.`, status, reason);
    }
    case 404:
      if (isPlayer && (reason === 'NO_ACTIVE_DEVICE' || /no active device/i.test(message))) {
        return new SpotifyApiError(
          'Nenhum dispositivo ativo. Abra o Spotify em algum aparelho (ou veja `devices` e use `transfer_playback`).',
          status,
          'NO_ACTIVE_DEVICE',
        );
      }
      return new SpotifyApiError(`Não encontrado no Spotify (404${detail ? `: ${detail}` : ''}): ${method} ${path}.`, status, reason);
    default:
      return new SpotifyApiError(`Erro do Spotify (HTTP ${status}${detail ? `: ${detail}` : ''}) em ${method} ${path}.`, status, reason);
  }
}

export interface RequestOptions {
  query?: Query;
  body?: unknown;
}

/**
 * Chamada à Web API com renovação de token em 401 (uma vez), espera do Retry-After em limite de taxa
 * e parada imediata em QUOTA_EXCEEDED, como pede o guia de quotas do tier Personal.
 */
export async function spotify<T = unknown>(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, options: RequestOptions = {}): Promise<T | null> {
  const url = new URL(API_BASE + path);
  for (const [key, value] of Object.entries(options.query ?? {})) {
    if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value));
  }
  const hasBody = options.body !== undefined;

  let token = await getAccessToken();
  let refreshed = false;
  let serverRetried = false;
  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
        },
        body: hasBody ? JSON.stringify(options.body) : undefined,
        signal: AbortSignal.timeout(20_000),
      });
    } catch (error) {
      throw new SpotifyApiError(`Falha de rede ao chamar o Spotify (${method} ${path}): ${(error as Error).message}`, 0);
    }

    if (res.status === 401 && !refreshed) {
      refreshed = true;
      await res.body?.cancel();
      token = await getAccessToken(token);
      continue;
    }

    if (res.status === 429) {
      const retryAfter = retryAfterSeconds(res);
      const body = await readBody(res);
      const reason = typeof body.error === 'object' ? body.error?.reason : undefined;
      if (reason === 'QUOTA_EXCEEDED') {
        throw new SpotifyApiError(
          `Cota da conta de desenvolvedor esgotada para este tipo de chamada (QUOTA_EXCEEDED). Não repita agora${
            retryAfter !== undefined ? `; libera em cerca de ${Math.ceil(retryAfter / 60)} min` : ''
          }.`,
          429,
          reason,
          retryAfter,
        );
      }
      const wait = retryAfter ?? 1;
      if (attempt < MAX_RATE_LIMIT_RETRIES && wait <= MAX_RETRY_AFTER_S) {
        await sleep(wait * 1000);
        continue;
      }
      throw new SpotifyApiError(`Limite de requisições do Spotify atingido (429). Tente de novo em ${wait} s.`, 429, undefined, wait);
    }

    // Só GET é repetido em 5xx: repetir POST/PUT pode duplicar faixa na playlist ou na fila.
    if (res.status >= 500 && method === 'GET' && !serverRetried) {
      serverRetried = true;
      await res.body?.cancel();
      await sleep(700);
      continue;
    }

    if (!res.ok) throw describe(res.status, await readBody(res), method, path);

    const text = await res.text();
    if (!text) return null;
    try {
      return JSON.parse(text) as T;
    } catch {
      // Alguns endpoints de player devolvem texto puro (ex.: snapshot ou vazio).
      return null;
    }
  }
}
