import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

import { parseRef } from '../dist/uri.js';
import { ALBUM_ID, CLIENT_ID, DEVICE_ID, startMock, TRACK_ID } from './mock-spotify.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const ENTRY = path.join(ROOT, 'dist', 'index.js');

const EXPECTED_TOOLS = [
  'add_to_queue', 'auth_status', 'devices', 'get_item', 'library_contains', 'library_list', 'library_remove', 'library_save',
  'login', 'logout', 'next', 'pause', 'play', 'playback_state', 'playlist_add', 'playlist_create', 'playlist_remove',
  'playlist_reorder', 'playlist_replace', 'playlist_update', 'previous', 'queue', 'recently_played', 'search', 'seek',
  'set_repeat', 'set_shuffle', 'set_volume', 'top_items', 'transfer_playback',
];

let mock;
const openClients = [];
const homes = [];

before(async () => {
  mock = await startMock();
});
after(async () => {
  await Promise.all(openClients.map((c) => c.close().catch(() => undefined)));
  await mock.close();
  await Promise.all(homes.map((h) => fs.rm(h, { recursive: true, force: true, maxRetries: 5 })));
});

async function newHome() {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'spotify-mcp-test-'));
  homes.push(home);
  return home;
}

function env(home) {
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('SPOTIFY_')));
  return { ...base, SPOTIFY_MCP_HOME: home, SPOTIFY_MCP_API_BASE: mock.apiBase, SPOTIFY_MCP_ACCOUNTS_BASE: mock.accountsBase };
}

async function connect(home, mode = 'auto') {
  const client = new Client({ name: 'spotify-mcp-test', version: '1.0.0' }, { versionNegotiation: { mode } });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [ENTRY], env: env(home), stderr: 'pipe' }));
  openClients.push(client);
  return client;
}

async function seed(home, options) {
  const token = mock.seedTokens(options);
  await fs.writeFile(path.join(home, 'token.json'), JSON.stringify(token));
  return token;
}

const text = (res) => res.content.map((c) => c.text).join('\n');
const data = (res) => {
  assert.equal(res.isError, undefined, `tool falhou: ${text(res)}`);
  return JSON.parse(text(res));
};

describe('protocolo', () => {
  test('negocia 2026-07-28 e expõe todas as tools', async () => {
    const client = await connect(await newHome());
    assert.equal(client.getNegotiatedProtocolVersion(), '2026-07-28');
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), EXPECTED_TOOLS);
    const search = tools.find((t) => t.name === 'search');
    assert.equal(search.annotations?.readOnlyHint, true, 'search deve ser marcada como somente leitura');
    assert.ok(search.inputSchema.properties.query, 'search deve anunciar o parâmetro query');
  });

  test('cliente legado (initialize de 2025) também é atendido', async () => {
    const client = await connect(await newHome(), 'legacy');
    const { tools } = await client.listTools();
    assert.equal(tools.length, EXPECTED_TOOLS.length);
  });
});

describe('autenticação', () => {
  test('sem login, as tools pedem login', async () => {
    const client = await connect(await newHome());
    const res = await client.callTool({ name: 'search', arguments: { query: 'queen' } });
    assert.equal(res.isError, true);
    assert.match(text(res), /login/);
    const status = data(await client.callTool({ name: 'auth_status', arguments: {} }));
    assert.equal(status.logged_in, false);
    assert.match(status.how_to_configure, /127\.0\.0\.1:8888\/callback/);
  });

  test('login PKCE pela CLI grava token e client_id', async () => {
    const home = await newHome();
    const child = spawn(process.execPath, [ENTRY, 'login', '--client-id', CLIENT_ID, '--no-browser', '--timeout', '30'], { env: env(home) });
    let out = '';
    let err = '';
    child.stderr.on('data', (c) => (err += c));
    const authorizeUrl = await new Promise((resolve, reject) => {
      child.stdout.on('data', (chunk) => {
        out += chunk;
        const m = out.match(/(http:\/\/127\.0\.0\.1:\d+\/accounts\/authorize\?\S+)/);
        if (m) resolve(new URL(m[1]));
      });
      child.on('exit', (code) => reject(new Error(`login saiu (${code}) antes de imprimir a URL: ${out} ${err}`)));
    });
    const q = authorizeUrl.searchParams;
    assert.equal(q.get('client_id'), CLIENT_ID);
    assert.equal(q.get('code_challenge_method'), 'S256');
    assert.match(q.get('scope'), /user-modify-playback-state/);
    const redirect = new URL(q.get('redirect_uri'));
    assert.equal(redirect.hostname, '127.0.0.1');
    assert.equal(redirect.pathname, '/callback');

    // state errado é ignorado e o login segue esperando
    const forged = await fetch(`${redirect.href}?code=X&state=errado`);
    assert.equal(forged.status, 400);

    mock.state.codes.set('CODE-OK', { challenge: q.get('code_challenge'), redirect_uri: redirect.href });
    const cb = await fetch(`${redirect.href}?code=CODE-OK&state=${encodeURIComponent(q.get('state'))}`);
    assert.equal(cb.status, 200);

    const code = await new Promise((resolve) => child.on('exit', resolve));
    assert.equal(code, 0, `login falhou: ${out} ${err}`);
    assert.match(out, /"display_name": "Teste"/);
    const token = JSON.parse(await fs.readFile(path.join(home, 'token.json'), 'utf8'));
    assert.equal(token.client_id, CLIENT_ID);
    assert.match(token.refresh_token, /^RT-/);
    const config = JSON.parse(await fs.readFile(path.join(home, 'config.json'), 'utf8'));
    assert.equal(config.client_id, CLIENT_ID);
  });

  test('login pela tool: fechar a conexão no meio encerra o listener e o processo', async () => {
    const home = await newHome();
    const transport = new StdioClientTransport({ command: process.execPath, args: [ENTRY], env: env(home), stderr: 'pipe' });
    let stderr = '';
    transport.stderr.on('data', (c) => (stderr += c));
    const client = new Client({ name: 'spotify-mcp-test', version: '1.0.0' }, { versionNegotiation: { mode: 'auto' } });
    await client.connect(transport);
    const pid = transport.pid;
    const pending = client
      .callTool({ name: 'login', arguments: { client_id: CLIENT_ID, open_browser: false, timeout_seconds: 120 } })
      .catch((error) => error);
    for (let i = 0; i < 50 && !/URL de autoriza/.test(stderr); i++) await new Promise((r) => setTimeout(r, 100));
    const redirect = new URL(new URL(stderr.match(/(http:\/\/\S+authorize\?\S+)/)[1]).searchParams.get('redirect_uri'));
    await client.close();
    await pending;
    let alive = true;
    for (let i = 0; i < 50 && alive; i++) {
      await new Promise((r) => setTimeout(r, 100));
      try {
        process.kill(pid, 0);
      } catch {
        alive = false;
      }
    }
    assert.equal(alive, false, 'o processo do servidor deveria ter saído');
    await assert.rejects(fetch(redirect), 'o listener do callback deveria estar fechado');
  });

  test('token vencido é renovado e o refresh token rotacionado é gravado', async () => {
    const home = await newHome();
    const seeded = await seed(home, { expired: true });
    const client = await connect(home);
    const res = data(await client.callTool({ name: 'search', arguments: { query: 'queen' } }));
    assert.equal(res.tracks.items[0].uri, `spotify:track:${TRACK_ID}`);
    const token = JSON.parse(await fs.readFile(path.join(home, 'token.json'), 'utf8'));
    assert.notEqual(token.refresh_token, seeded.refresh_token);
  });

  test('401 com token dentro da validade força uma renovação e repete a chamada', async () => {
    const home = await newHome();
    await seed(home, { accessValid: false });
    const client = await connect(home);
    const res = data(await client.callTool({ name: 'search', arguments: { query: 'queen' } }));
    assert.equal(res.tracks.total, 42);
  });

  test('dois processos com o mesmo login renovam uma vez só (refresh token rotativo)', async () => {
    const home = await newHome();
    const seeded = await seed(home, { expired: true });
    const [a, b] = await Promise.all([connect(home), connect(home)]);
    const before = mock.state.tokenCalls.length;
    const [ra, rb] = await Promise.all([
      a.callTool({ name: 'search', arguments: { query: 'a' } }),
      b.callTool({ name: 'search', arguments: { query: 'b' } }),
    ]);
    data(ra);
    data(rb);
    const refreshes = mock.state.tokenCalls.slice(before).filter((c) => c.refresh_token === seeded.refresh_token);
    assert.equal(refreshes.length, 1, 'o refresh token antigo deve ser usado uma única vez');
  });

  test('refresh token revogado apaga o login e pede login de novo', async () => {
    const home = await newHome();
    const seeded = await seed(home, { expired: true });
    mock.state.validRefresh.delete(seeded.refresh_token);
    const client = await connect(home);
    const res = await client.callTool({ name: 'search', arguments: { query: 'queen' } });
    assert.equal(res.isError, true);
    assert.match(text(res), /login/);
    await assert.rejects(fs.access(path.join(home, 'token.json')), 'token.json deveria ter sido apagado');
  });
});

describe('Web API', () => {
  let client;
  before(async () => {
    const home = await newHome();
    await seed(home);
    client = await connect(home);
  });

  test('play sem dispositivo ativo usa o dispositivo disponível', async () => {
    const res = data(await client.callTool({ name: 'play', arguments: { uris: [`https://open.spotify.com/intl-pt/track/${TRACK_ID}?si=abc`] } }));
    assert.equal(res.device_id, DEVICE_ID);
    const plays = mock.state.apiCalls.filter((c) => c.path === '/me/player/play');
    assert.deepEqual(plays.at(-1).body, { uris: [`spotify:track:${TRACK_ID}`] });
    assert.equal(plays.at(-1).query.device_id, DEVICE_ID);
  });

  test('dispositivo por nome é resolvido para o ID', async () => {
    const res = data(await client.callTool({ name: 'play', arguments: { device: 'notebook' } }));
    assert.equal(res.device_id, DEVICE_ID);
    assert.equal(res.action, 'retomado');
  });

  test('429 com Retry-After espera e repete', async () => {
    const res = data(await client.callTool({ name: 'top_items', arguments: { type: 'tracks' } }));
    assert.equal(res.items.length, 1);
    assert.equal(mock.state.topTracksHits, 2);
  });

  test('QUOTA_EXCEEDED para sem repetir', async () => {
    const res = await client.callTool({ name: 'library_list', arguments: { kind: 'tracks' } });
    assert.equal(res.isError, true);
    assert.match(text(res), /QUOTA_EXCEEDED/);
    assert.equal(mock.state.apiCalls.filter((c) => c.path === '/me/tracks').length, 1);
  });

  test('get_item de álbum aproveita as faixas embutidas', async () => {
    const res = data(await client.callTool({ name: 'get_item', arguments: { uri: `spotify:album:${ALBUM_ID}` } }));
    assert.equal(res.tracks.items.length, 2);
    assert.equal(res.tracks.items[1].n, 2);
    assert.ok(!mock.state.apiCalls.some((c) => c.path === `/albums/${ALBUM_ID}/tracks`));
  });

  test('argumento inválido volta como erro legível', async () => {
    const res = await client.callTool({ name: 'play', arguments: { uris: ['spotify:album:' + ALBUM_ID] } });
    assert.equal(res.isError, true);
    assert.match(text(res), /tipo album/);
  });
});

describe('parseRef', () => {
  test('aceita URI, link com intl e ?si, e ID puro com tipo padrão', () => {
    assert.equal(parseRef(`spotify:track:${TRACK_ID}`, ['track']).uri, `spotify:track:${TRACK_ID}`);
    assert.equal(parseRef(`https://open.spotify.com/intl-pt/album/${ALBUM_ID}?si=x`, ['album']).id, ALBUM_ID);
    assert.equal(parseRef(TRACK_ID, ['track'], 'track').uri, `spotify:track:${TRACK_ID}`);
    assert.equal(parseRef(`spotify:user:fulano:playlist:${ALBUM_ID}`, ['playlist']).type, 'playlist');
  });
  test('recusa tipo não permitido, link de outro site e ID malformado', () => {
    assert.throws(() => parseRef(`spotify:album:${ALBUM_ID}`, ['track']), /tipo album/);
    assert.throws(() => parseRef(`https://example.com/track/${TRACK_ID}`, ['track']), /não é do Spotify/);
    assert.throws(() => parseRef('spotify:track:curto', ['track']), /ID do Spotify inválido/);
    assert.throws(() => parseRef(TRACK_ID, ['track']), /Não reconheci/);
  });
});
