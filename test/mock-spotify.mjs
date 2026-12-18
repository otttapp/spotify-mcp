// Spotify simulado (accounts + Web API) para os testes. Reproduz o que importa para o servidor:
// PKCE com verificação do code_verifier, refresh token rotativo (o antigo deixa de valer),
// 401 para token desconhecido, 404 NO_ACTIVE_DEVICE, 429 com Retry-After e 429 QUOTA_EXCEEDED.
import { createHash } from 'node:crypto';
import http from 'node:http';

export const CLIENT_ID = '0123456789abcdef0123456789abcdef';
export const DEVICE_ID = 'a'.repeat(40);
export const TRACK_ID = '4iV5W9uYEdYUVa79Axb7Rh';
export const ALBUM_ID = '1Je1IMUlBXcx1Fz0WE7oPT';

const json = (res, status, body, headers = {}) => {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(body === undefined ? '' : JSON.stringify(body));
};

const readBody = (req) =>
  new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => resolve(data));
  });

const track = (id = TRACK_ID) => ({
  type: 'track',
  id,
  name: 'Faixa de Teste',
  uri: `spotify:track:${id}`,
  duration_ms: 215000,
  explicit: false,
  artists: [{ name: 'Artista' }],
  album: { name: 'Álbum', release_date: '2020-01-01', type: 'album', uri: `spotify:album:${ALBUM_ID}` },
  external_urls: { spotify: `https://open.spotify.com/track/${id}` },
});

export async function startMock() {
  const state = {
    codes: new Map(), // code -> { challenge, redirect_uri }
    validRefresh: new Set(),
    validAccess: new Set(),
    tokenCalls: [],
    apiCalls: [],
    counter: 0,
    topTracksHits: 0,
    refreshDelayMs: 300,
  };

  const issue = () => {
    state.counter += 1;
    const access = `AT-${state.counter}`;
    const refresh = `RT-${state.counter}`;
    state.validAccess.add(access);
    state.validRefresh.add(refresh);
    return { access_token: access, token_type: 'Bearer', expires_in: 3600, refresh_token: refresh, scope: 'user-read-playback-state user-top-read' };
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://mock');
    const body = await readBody(req);

    if (url.pathname === '/accounts/api/token' && req.method === 'POST') {
      const form = new URLSearchParams(body);
      state.tokenCalls.push(Object.fromEntries(form));
      if (form.get('client_id') !== CLIENT_ID) return json(res, 400, { error: 'invalid_client', error_description: 'Invalid client' });
      if (form.get('grant_type') === 'authorization_code') {
        const entry = state.codes.get(form.get('code'));
        const challenge = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
        if (!entry || entry.challenge !== challenge || entry.redirect_uri !== form.get('redirect_uri')) {
          return json(res, 400, { error: 'invalid_grant', error_description: 'Invalid authorization code' });
        }
        state.codes.delete(form.get('code'));
        return json(res, 200, issue());
      }
      if (form.get('grant_type') === 'refresh_token') {
        await new Promise((r) => setTimeout(r, state.refreshDelayMs));
        const rt = form.get('refresh_token');
        if (!state.validRefresh.has(rt)) return json(res, 400, { error: 'invalid_grant', error_description: 'Refresh token revoked' });
        state.validRefresh.delete(rt);
        return json(res, 200, issue());
      }
      return json(res, 400, { error: 'unsupported_grant_type' });
    }

    if (!url.pathname.startsWith('/v1/')) return json(res, 404, { error: { status: 404, message: 'not found' } });
    const path = url.pathname.slice(3);
    state.apiCalls.push({ method: req.method, path, query: Object.fromEntries(url.searchParams), body: body ? JSON.parse(body) : undefined });

    const auth = (req.headers.authorization ?? '').replace(/^Bearer /, '');
    if (!state.validAccess.has(auth)) return json(res, 401, { error: { status: 401, message: 'The access token expired' } });

    const route = `${req.method} ${path}`;
    switch (true) {
      case route === 'GET /me':
        return json(res, 200, { id: 'user1', account_id: 'acc-1', display_name: 'Teste', uri: 'spotify:user:user1', type: 'user' });
      case route === 'GET /search':
        return json(res, 200, {
          tracks: { href: '', total: 42, offset: 0, limit: Number(url.searchParams.get('limit')), next: 'x', items: [track()] },
        });
      case route === 'GET /me/player/devices':
        return json(res, 200, {
          devices: [{ id: DEVICE_ID, name: 'Notebook', type: 'Computer', is_active: false, volume_percent: 40, supports_volume: true, is_restricted: false }],
        });
      case route === 'PUT /me/player/play':
        if (!url.searchParams.get('device_id')) {
          return json(res, 404, { error: { status: 404, message: 'Player command failed: No active device found', reason: 'NO_ACTIVE_DEVICE' } });
        }
        res.writeHead(204).end();
        return;
      case route === 'GET /me/top/tracks':
        state.topTracksHits += 1;
        if (state.topTracksHits === 1) return json(res, 429, { error: { status: 429, message: 'Too many requests' } }, { 'Retry-After': '1' });
        return json(res, 200, { total: 1, offset: 0, limit: 20, next: null, items: [track()] });
      case route === 'GET /me/tracks':
        return json(res, 429, { error: { status: 429, message: 'Too many requests', reason: 'QUOTA_EXCEEDED' } }, { 'Retry-After': '3600' });
      case route === `GET /albums/${ALBUM_ID}`:
        return json(res, 200, {
          type: 'album',
          name: 'Álbum',
          uri: `spotify:album:${ALBUM_ID}`,
          artists: [{ name: 'Artista' }],
          total_tracks: 2,
          tracks: { total: 2, offset: 0, limit: 50, next: null, items: [{ ...track(), track_number: 1 }, { ...track('1301WleyT98MSxVHPZCA6M'), track_number: 2 }] },
        });
      default:
        return json(res, 404, { error: { status: 404, message: `rota simulada inexistente: ${route}` } });
    }
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    state,
    accountsBase: `http://127.0.0.1:${port}/accounts`,
    apiBase: `http://127.0.0.1:${port}/v1`,
    /** Gera um token já gravado no disco, como se o usuário tivesse logado antes. */
    seedTokens({ expired = false, accessValid = true } = {}) {
      const t = issue();
      if (!accessValid) state.validAccess.delete(t.access_token);
      return {
        client_id: CLIENT_ID,
        access_token: t.access_token,
        refresh_token: t.refresh_token,
        expires_at: expired ? Date.now() - 1000 : Date.now() + 3_600_000,
        scope: t.scope,
        obtained_at: new Date().toISOString(),
      };
    },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
