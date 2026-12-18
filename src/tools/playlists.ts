import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';

import * as fmt from '../format.js';
import { spotify } from '../spotify.js';
import { parseRef, parseRefs } from '../uri.js';
import { DESTRUCTIVE, IDEMPOTENT_WRITE, result, WRITE } from './common.js';

type Obj = Record<string, any>;

const playlistParam = z.string().describe('Playlist (URI, link ou ID).');
const itemsParam = (min: number) =>
  z.array(z.string()).min(min).max(100).describe('Faixas ou episódios (URI, link ou ID de faixa), até 100 por chamada.');
const snapshotParam = z.string().optional().describe('snapshot_id da playlist, para aplicar a mudança sobre uma versão conhecida.');

const playlistId = (value: string) => parseRef(value, ['playlist'], 'playlist').id;
const itemUris = (values: string[]) => parseRefs(values, ['track', 'episode'], 'track').map((r) => r.uri);

export function registerPlaylistTools(server: McpServer) {
  server.registerTool(
    'playlist_create',
    {
      title: 'Criar playlist',
      description: 'Cria uma playlist na conta do usuário. Nasce privada, a menos que public seja true.',
      inputSchema: z.object({
        name: z.string().min(1).max(100),
        description: z.string().max(300).optional(),
        public: z.boolean().optional().describe('Visível no perfil (padrão false).'),
        collaborative: z.boolean().optional().describe('Outros podem editar; exige public false.'),
      }),
      annotations: WRITE,
    },
    async ({ name, description, public: isPublic, collaborative }) => {
      if (collaborative && isPublic) throw new Error('Playlist colaborativa precisa ser privada (public false).');
      const p = await spotify<Obj>('POST', '/me/playlists', {
        body: { name, description, public: isPublic ?? false, collaborative: collaborative ?? undefined },
      });
      return result({ ok: true, playlist: fmt.playlist(p), id: p?.id });
    },
  );

  server.registerTool(
    'playlist_update',
    {
      title: 'Editar playlist',
      description: 'Muda nome, descrição, visibilidade ou modo colaborativo de uma playlist do usuário.',
      inputSchema: z.object({
        playlist: playlistParam,
        name: z.string().min(1).max(100).optional(),
        description: z.string().max(300).optional(),
        public: z.boolean().optional(),
        collaborative: z.boolean().optional(),
      }),
      annotations: IDEMPOTENT_WRITE,
    },
    async ({ playlist, ...fields }) => {
      const body = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
      if (!Object.keys(body).length) throw new Error('Informe ao menos um campo para alterar.');
      if (body.collaborative === true && body.public === true) throw new Error('Playlist colaborativa precisa ser privada (public false).');
      await spotify('PUT', `/playlists/${playlistId(playlist)}`, { body });
      return result({ ok: true, updated: Object.keys(body) });
    },
  );

  server.registerTool(
    'playlist_add',
    {
      title: 'Adicionar à playlist',
      description: 'Adiciona faixas ou episódios a uma playlist (no fim, ou na posição indicada). Itens repetidos são aceitos.',
      inputSchema: z.object({
        playlist: playlistParam,
        uris: itemsParam(1),
        position: z.number().int().min(0).optional().describe('Posição de inserção (0 = topo). Sem ela, vai para o fim.'),
      }),
      annotations: WRITE,
    },
    async ({ playlist, uris, position }) => {
      const list = itemUris(uris);
      const res = await spotify<Obj>('POST', `/playlists/${playlistId(playlist)}/items`, { body: { uris: list, position } });
      return result({ ok: true, added: list.length, snapshot_id: res?.snapshot_id });
    },
  );

  server.registerTool(
    'playlist_remove',
    {
      title: 'Remover da playlist',
      description: 'Remove faixas ou episódios de uma playlist (todas as ocorrências de cada item).',
      inputSchema: z.object({ playlist: playlistParam, uris: itemsParam(1), snapshot_id: snapshotParam }),
      annotations: DESTRUCTIVE,
    },
    async ({ playlist, uris, snapshot_id }) => {
      const list = itemUris(uris);
      const res = await spotify<Obj>('DELETE', `/playlists/${playlistId(playlist)}/items`, {
        body: { items: list.map((uri) => ({ uri })), snapshot_id },
      });
      return result({ ok: true, removed: list.length, snapshot_id: res?.snapshot_id });
    },
  );

  server.registerTool(
    'playlist_reorder',
    {
      title: 'Reordenar playlist',
      description: 'Move um bloco de itens: pega range_length itens a partir de range_start e insere antes de insert_before (posições começam em 0).',
      inputSchema: z.object({
        playlist: playlistParam,
        range_start: z.number().int().min(0),
        insert_before: z.number().int().min(0),
        range_length: z.number().int().min(1).optional().describe('Quantos itens mover (padrão 1).'),
        snapshot_id: snapshotParam,
      }),
      annotations: WRITE,
    },
    async ({ playlist, range_start, insert_before, range_length, snapshot_id }) => {
      const res = await spotify<Obj>('PUT', `/playlists/${playlistId(playlist)}/items`, {
        body: { range_start, insert_before, range_length: range_length ?? 1, snapshot_id },
      });
      return result({ ok: true, snapshot_id: res?.snapshot_id });
    },
  );

  server.registerTool(
    'playlist_replace',
    {
      title: 'Substituir itens da playlist',
      description: 'Apaga todos os itens da playlist e deixa só os informados (lista vazia esvazia a playlist). Até 100 itens.',
      inputSchema: z.object({ playlist: playlistParam, uris: itemsParam(0) }),
      annotations: { ...DESTRUCTIVE, idempotentHint: true },
    },
    async ({ playlist, uris }) => {
      const list = itemUris(uris);
      const res = await spotify<Obj>('PUT', `/playlists/${playlistId(playlist)}/items`, { body: { uris: list } });
      return result({ ok: true, total: list.length, snapshot_id: res?.snapshot_id });
    },
  );
}
