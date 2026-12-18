import os from 'node:os';
import path from 'node:path';

import { readJson, writeJsonAtomic } from './fsutil.js';

export const VERSION = '1.0.0';

// Só o necessário para as tools deste servidor (Personal OpenAPI spec, dez/2026).
export const SCOPES = [
  'user-read-playback-state',
  'user-modify-playback-state',
  'user-read-currently-playing',
  'user-read-recently-played',
  'user-top-read',
  'playlist-read-private',
  'playlist-read-collaborative',
  'playlist-modify-private',
  'playlist-modify-public',
  'user-library-read',
  'user-library-modify',
  'user-follow-read',
  'user-follow-modify',
] as const;

export const DEFAULT_REDIRECT_URI = 'http://127.0.0.1:8888/callback';
export const DASHBOARD_URL = 'https://developer.spotify.com/dashboard';

const CLIENT_ID_RE = /^[0-9a-f]{32}$/i;

export function configDir(): string {
  const override = process.env.SPOTIFY_MCP_HOME;
  if (override) return override;
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming'), 'spotify-mcp');
  }
  return path.join(process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), '.config'), 'spotify-mcp');
}

export const configFile = () => path.join(configDir(), 'config.json');
export const tokenFile = () => path.join(configDir(), 'token.json');
export const lockFile = () => path.join(configDir(), 'token.lock');

interface ConfigFile {
  client_id?: string;
}

export function isValidClientId(value: string): boolean {
  return CLIENT_ID_RE.test(value);
}

export async function resolveClientId(): Promise<{ clientId: string; source: 'env' | 'arquivo' } | null> {
  const fromEnv = process.env.SPOTIFY_CLIENT_ID?.trim();
  if (fromEnv) {
    if (!isValidClientId(fromEnv)) {
      throw new Error(`SPOTIFY_CLIENT_ID inválido: esperado 32 caracteres hexadecimais, recebido "${fromEnv}".`);
    }
    return { clientId: fromEnv, source: 'env' };
  }
  const cfg = await readJson<ConfigFile>(configFile());
  if (cfg?.client_id && isValidClientId(cfg.client_id)) return { clientId: cfg.client_id, source: 'arquivo' };
  return null;
}

export async function saveClientId(clientId: string): Promise<void> {
  if (!isValidClientId(clientId)) {
    throw new Error(`Client ID inválido: esperado 32 caracteres hexadecimais (copie de ${DASHBOARD_URL}, no app criado).`);
  }
  const cfg = (await readJson<ConfigFile>(configFile())) ?? {};
  await writeJsonAtomic(configFile(), { ...cfg, client_id: clientId.toLowerCase() });
}

/** Redirect de loopback. Com PKCE o Spotify aceita qualquer porta em 127.0.0.1 desde que o caminho bata com o cadastrado. */
export function redirectUri(): URL {
  const raw = process.env.SPOTIFY_REDIRECT_URI?.trim() || DEFAULT_REDIRECT_URI;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`SPOTIFY_REDIRECT_URI inválido: "${raw}".`);
  }
  if (url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname) || !url.port) {
    throw new Error(
      `SPOTIFY_REDIRECT_URI precisa ser loopback com porta explícita, como ${DEFAULT_REDIRECT_URI} (o Spotify não aceita "localhost").`,
    );
  }
  return url;
}

export function missingClientIdMessage(): string {
  const redirect = redirectUri().href;
  return [
    'Nenhum Client ID do Spotify configurado.',
    `1. Abra ${DASHBOARD_URL} e crie um app (Web API marcada).`,
    `2. Em Redirect URIs, cadastre exatamente: ${redirect}`,
    '3. Copie o Client ID do app e chame a tool `login` passando client_id (ou rode `npm run login -- --client-id <id>`).',
    'O dono do app precisa ter Spotify Premium; outras contas só funcionam se forem adicionadas em User Management (até 5).',
  ].join('\n');
}
