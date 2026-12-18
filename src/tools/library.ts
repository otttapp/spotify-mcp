import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';

import * as fmt from '../format.js';
import { spotify } from '../spotify.js';
import { parseRefs, type SpotifyType } from '../uri.js';
import { DESTRUCTIVE, IDEMPOTENT_WRITE, limitParam, offsetParam, READ_ONLY, result } from './common.js';

type Obj = Record<string, any>;

const LIBRARY_TYPES: SpotifyType[] = ['track', 'album', 'episode', 'show', 'audiobook', 'artist', 'user', 'playlist'];

const urisParam = z
  .array(z.string())
  .min(1)
  .max(40)
  .describe('Até 40 itens (URI ou link): faixa, álbum, episódio, podcast, audiolivro, artista, usuário ou playlist. ID puro é tratado como faixa.');

type ListKind = 'tracks' | 'albums' | 'playlists' | 'shows' | 'episodes' | 'audiobooks';

const KINDS: Record<ListKind, { path: string; pick: (it: Obj) => unknown }> = {
  tracks: { path: '/me/tracks', pick: (it: Obj) => ({ added_at: it.added_at, ...fmt.track(it.track) }) },
  albums: { path: '/me/albums', pick: (it: Obj) => ({ added_at: it.added_at, ...fmt.album(it.album) }) },
  playlists: { path: '/me/playlists', pick: (it: Obj) => fmt.playlist(it) },
  shows: { path: '/me/shows', pick: (it: Obj) => ({ added_at: it.added_at, ...fmt.show(it.show) }) },
  episodes: { path: '/me/episodes', pick: (it: Obj) => ({ added_at: it.added_at, ...fmt.episode(it.episode) }) },
  audiobooks: { path: '/me/audiobooks', pick: (it: Obj) => ({ added_at: it.added_at, ...fmt.audiobook(it.audiobook ?? it) }) },
};

export function registerLibraryTools(server: McpServer) {
  server.registerTool(
    'library_list',
    {
      title: 'Biblioteca',
      description:
        'Lista a biblioteca do usuário: músicas curtidas (tracks), álbuns, playlists, artistas seguidos, podcasts (shows), episódios ou audiolivros.',
      inputSchema: z.object({
        kind: z.enum(['tracks', 'albums', 'playlists', 'artists', 'shows', 'episodes', 'audiobooks']),
        limit: limitParam(50, 20),
        offset: offsetParam.describe('Posição inicial (não vale para artists; use after).'),
        after: z.string().optional().describe('Só para artists: cursor `next_after` da página anterior.'),
      }),
      annotations: READ_ONLY,
    },
    async ({ kind, limit, offset, after }) => {
      if (kind === 'artists') {
        const res = await spotify<Obj>('GET', '/me/following', { query: { type: 'artist', limit: limit ?? 20, after } });
        const artists = res?.artists;
        return result({
          kind,
          total: artists?.total,
          next_after: artists?.cursors?.after ?? undefined,
          items: ((artists?.items ?? []) as Obj[]).map(fmt.artist),
        });
      }
      const spec = KINDS[kind];
      const page = await spotify<Obj>('GET', spec.path, { query: { limit: limit ?? 20, offset } });
      return result({
        kind,
        total: page?.total,
        offset: page?.offset,
        next_offset: fmt.nextOffset(page),
        items: ((page?.items ?? []) as Obj[]).filter(Boolean).map(spec.pick),
      });
    },
  );

  server.registerTool(
    'library_save',
    {
      title: 'Salvar na biblioteca',
      description: 'Curte faixas, salva álbuns/podcasts/episódios/audiolivros, segue artistas, usuários ou playlists.',
      inputSchema: z.object({ uris: urisParam }),
      annotations: IDEMPOTENT_WRITE,
    },
    async ({ uris }) => {
      const refs = parseRefs(uris, LIBRARY_TYPES, 'track');
      await spotify('PUT', '/me/library', { query: { uris: refs.map((r) => r.uri).join(',') } });
      return result({ ok: true, saved: refs.map((r) => r.uri) });
    },
  );

  server.registerTool(
    'library_remove',
    {
      title: 'Remover da biblioteca',
      description: 'Descurte faixas, remove álbuns/podcasts/episódios/audiolivros, deixa de seguir artistas, usuários ou playlists.',
      inputSchema: z.object({ uris: urisParam }),
      annotations: { ...DESTRUCTIVE, idempotentHint: true },
    },
    async ({ uris }) => {
      const refs = parseRefs(uris, LIBRARY_TYPES, 'track');
      await spotify('DELETE', '/me/library', { query: { uris: refs.map((r) => r.uri).join(',') } });
      return result({ ok: true, removed: refs.map((r) => r.uri) });
    },
  );

  server.registerTool(
    'library_contains',
    {
      title: 'Está na biblioteca?',
      description: 'Diz, para cada item, se ele está salvo/curtido/seguido na biblioteca do usuário.',
      inputSchema: z.object({ uris: urisParam }),
      annotations: READ_ONLY,
    },
    async ({ uris }) => {
      const refs = parseRefs(uris, LIBRARY_TYPES, 'track');
      const flags = (await spotify<boolean[]>('GET', '/me/library/contains', { query: { uris: refs.map((r) => r.uri).join(',') } })) ?? [];
      return result({ items: refs.map((r, i) => ({ uri: r.uri, saved: flags[i] ?? null })) });
    },
  );
}
