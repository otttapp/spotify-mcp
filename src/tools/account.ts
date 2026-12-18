import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';

import { AuthError, deleteToken, loadToken, login } from '../auth.js';
import { configDir, isValidClientId, missingClientIdMessage, redirectUri, resolveClientId, saveClientId, SCOPES } from '../config.js';
import { spotify, SpotifyApiError } from '../spotify.js';
import { result } from './common.js';

interface Me {
  id: string;
  account_id?: string;
  display_name?: string;
  uri: string;
  external_urls?: { spotify?: string };
}

export async function currentUser() {
  const me = await spotify<Me>('GET', '/me');
  return me ? { display_name: me.display_name, id: me.id, account_id: me.account_id, uri: me.uri, url: me.external_urls?.spotify } : null;
}

export async function performLogin(
  args: { client_id?: string; timeout_seconds?: number; open_browser?: boolean },
  onUrl?: (url: string) => void,
  signal?: AbortSignal,
) {
  if (args.client_id) {
    const id = args.client_id.trim();
    if (!isValidClientId(id)) throw new Error('client_id inválido: são 32 caracteres hexadecimais, copiados do app no Developer Dashboard.');
    if (process.env.SPOTIFY_CLIENT_ID && process.env.SPOTIFY_CLIENT_ID.trim().toLowerCase() !== id.toLowerCase()) {
      throw new Error('A variável SPOTIFY_CLIENT_ID está definida com outro valor e tem prioridade; ajuste-a na configuração do MCP.');
    }
    await saveClientId(id);
  }
  const resolved = await resolveClientId();
  if (!resolved) throw new Error(missingClientIdMessage());

  const done = await login({
    clientId: resolved.clientId,
    timeoutMs: (args.timeout_seconds ?? 180) * 1000,
    openBrowser: args.open_browser ?? true,
    onAuthorizeUrl: onUrl,
    signal,
  });

  const granted = new Set(done.token.scope.split(' ').filter(Boolean));
  const missing = SCOPES.filter((s) => !granted.has(s));
  let user: Awaited<ReturnType<typeof currentUser>> = null;
  let warning: string | undefined;
  try {
    user = await currentUser();
  } catch (error) {
    warning =
      error instanceof SpotifyApiError && error.status === 403
        ? 'Login salvo, mas o Spotify negou /me (403): confira se o dono do app tem Premium e se esta conta está em User Management do app.'
        : `Login salvo, mas a verificação do perfil falhou: ${(error as Error).message}`;
  }
  return {
    ok: true,
    user,
    missing_scopes: missing.length ? missing : undefined,
    warning,
    redirect_uri_used: done.redirect_uri,
  };
}

export function registerAccountTools(server: McpServer) {
  server.registerTool(
    'login',
    {
      title: 'Conectar ao Spotify',
      description:
        'Autoriza o acesso à conta Spotify (OAuth PKCE): abre o navegador e espera o usuário aprovar. ' +
        'Na primeira vez, passe o client_id do app criado em developer.spotify.com/dashboard; ele fica salvo. ' +
        'Use quando outra tool disser que não há login ou que é preciso autorizar de novo.',
      inputSchema: z.object({
        client_id: z.string().optional().describe('Client ID do app no Spotify Developer Dashboard (32 hex). Só na primeira vez ou para trocar.'),
        timeout_seconds: z.number().int().min(30).max(600).optional().describe('Quanto esperar pela aprovação no navegador (padrão 180).'),
        open_browser: z.boolean().optional().describe('Abrir o navegador automaticamente (padrão true).'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (args, ctx) => {
      const data = await performLogin(
        args,
        (url) => {
          console.error(`[spotify-mcp] URL de autorização: ${url}`);
          try {
            ctx.mcpReq.log('info', `Abra para autorizar o Spotify: ${url}`).catch(() => undefined);
          } catch {
            // cliente sem a capability de logging: a URL já foi para o stderr
          }
        },
        ctx.mcpReq.signal,
      );
      return result(data);
    },
  );

  server.registerTool(
    'auth_status',
    {
      title: 'Situação do login',
      description: 'Mostra se há Client ID configurado e login válido, a conta conectada, os escopos concedidos e onde os arquivos ficam.',
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async () => {
      const client = await resolveClientId().catch((error: Error) => ({ error: error.message }));
      const token = await loadToken();
      const status: Record<string, unknown> = {
        client_id: client && 'clientId' in client ? `${client.clientId.slice(0, 6)}… (${client.source})` : null,
        client_id_error: client && 'error' in client ? client.error : undefined,
        redirect_uri_to_register: redirectUri().href,
        config_dir: configDir(),
        logged_in: Boolean(token),
      };
      if (!client) status.how_to_configure = missingClientIdMessage();
      if (token) {
        status.scopes = token.scope.split(' ').filter(Boolean);
        status.authorized_at = token.obtained_at;
        try {
          status.user = await currentUser();
        } catch (error) {
          status.user_error = (error as Error).message;
          if (error instanceof AuthError && error.kind === 'reautenticar') status.logged_in = false;
        }
      }
      return result(status);
    },
  );

  server.registerTool(
    'logout',
    {
      title: 'Desconectar do Spotify',
      description:
        'Apaga o token salvo nesta máquina (o Client ID continua salvo). Para revogar de vez, remova o app em spotify.com/account/apps.',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      const removed = await deleteToken();
      return result({ ok: true, removed });
    },
  );
}
