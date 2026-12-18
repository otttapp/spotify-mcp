import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';

import * as fmt from '../format.js';
import { spotify, SpotifyApiError } from '../spotify.js';
import { parseRef, SPOTIFY_TYPES } from '../uri.js';
import { limitParam, offsetParam, READ_ONLY, result } from './common.js';

type Obj = Record<string, any>;

const SEARCH_TYPES = ['track', 'album', 'artist', 'playlist', 'show', 'episode', 'audiobook'] as const;
const DETAIL_TYPES = SPOTIFY_TYPES.filter((t) => t !== 'user');

type DetailType = (typeof DETAIL_TYPES)[number];
/** Limite máximo e padrão da lista interna por tipo; os máximos vêm da spec Personal. */
const CHILD_LIMIT: Partial<Record<DetailType, { max: number; def: number }>> = {
  album: { max: 50, def: 50 },
  artist: { max: 10, def: 10 },
  playlist: { max: 100, def: 50 },
  show: { max: 50, def: 20 },
  audiobook: { max: 50, def: 20 },
};

const page = (p: Obj | null | undefined, map: (x: Obj) => unknown) => ({
  total: p?.total,
  offset: p?.offset,
  next_offset: fmt.nextOffset(p),
  items: ((p?.items ?? []) as Obj[]).filter(Boolean).map(map),
});

/** Usa a primeira página que já vem embutida no objeto pai, poupando uma chamada (a cota do tier Personal é por conta). */
function embeddedPage(embedded: Obj | undefined, limit: number, offset: number | undefined): Obj | undefined {
  if (offset || !Array.isArray(embedded?.items) || embedded.items.length < Math.min(limit, embedded.total ?? 0)) return undefined;
  const total = embedded.total ?? embedded.items.length;
  return { total, offset: 0, limit, items: embedded.items.slice(0, limit), next: total > limit ? 'more' : null };
}

export function registerCatalogTools(server: McpServer) {
  server.registerTool(
    'search',
    {
      title: 'Buscar no Spotify',
      description:
        'Busca no catálogo. Aceita filtros no texto: artist:, album:, track:, year: (ex.: 1990-1999), genre:, isrc:, upc:, tag:new. ' +
        'Retorna até 10 por tipo (limite do Spotify); pagine com offset.',
      inputSchema: z.object({
        query: z.string().min(1).describe('Texto da busca, ex.: "bohemian rhapsody artist:queen".'),
        types: z.array(z.enum(SEARCH_TYPES)).min(1).optional().describe('Tipos a buscar (padrão ["track"]).'),
        limit: limitParam(10, 5),
        offset: z.number().int().min(0).max(1000).optional().describe('Posição inicial (0 a 1000).'),
        market: z.string().regex(/^[A-Z]{2}$/).optional().describe('País ISO (ex.: BR). Sem ele vale o país da conta.'),
        best_match: z.boolean().optional().describe('Incluir o melhor resultado entre todos os tipos (padrão false).'),
      }),
      annotations: READ_ONLY,
    },
    async ({ query, types, limit, offset, market, best_match }) => {
      const res = await spotify<Obj>('GET', '/search', {
        query: { q: query, type: (types ?? ['track']).join(','), limit: limit ?? 5, offset, market, best_match },
      });
      const out: Record<string, unknown> = {};
      if (best_match) out.best_match = fmt.item(res?.best_match?.items?.[0]);
      for (const type of types ?? ['track']) {
        const key = `${type}s`;
        if (res?.[key]) out[key] = page(res[key], fmt.item);
      }
      return result(out);
    },
  );

  server.registerTool(
    'get_item',
    {
      title: 'Detalhes de um item',
      description:
        'Detalhes de qualquer item por URI ou link: faixa, álbum (com faixas), artista (com discografia), playlist (com itens), ' +
        'podcast (com episódios), episódio, audiolivro (com capítulos) ou capítulo. limit/offset paginam a lista interna.',
      inputSchema: z.object({
        uri: z.string().describe('URI (spotify:album:ID) ou link do open.spotify.com.'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe('Tamanho da lista interna (máximo: álbum 50, artista 10, playlist 100, podcast 50, audiolivro 50).'),
        offset: offsetParam,
        include_groups: z
          .array(z.enum(['album', 'single', 'appears_on', 'compilation']))
          .optional()
          .describe('Só para artista: tipos de lançamento (padrão album e single).'),
      }),
      annotations: READ_ONLY,
    },
    async ({ uri, limit, offset, include_groups }) => {
      const ref = parseRef(uri, DETAIL_TYPES);
      const bounds = CHILD_LIMIT[ref.type as DetailType];
      const childLimit = bounds ? Math.min(limit ?? bounds.def, bounds.max) : 20;
      const listQuery = { limit: childLimit, offset };

      switch (ref.type) {
        case 'track': {
          const t = await spotify<Obj>('GET', `/tracks/${ref.id}`);
          return result({
            ...fmt.track(t),
            album: fmt.album(t?.album),
            track_number: t?.track_number,
            disc_number: t?.disc_number,
            isrc: t?.external_ids?.isrc,
          });
        }
        case 'album': {
          const a = await spotify<Obj>('GET', `/albums/${ref.id}`);
          const tracks = embeddedPage(a?.tracks, childLimit, offset) ?? (await spotify<Obj>('GET', `/albums/${ref.id}/tracks`, { query: listQuery }));
          return result({ ...fmt.album(a), genres: a?.genres?.length ? a.genres : undefined, tracks: page(tracks, (t) => ({ n: t.track_number, ...fmt.track(t) })) });
        }
        case 'artist': {
          const a = await spotify<Obj>('GET', `/artists/${ref.id}`);
          const albums = await spotify<Obj>('GET', `/artists/${ref.id}/albums`, {
            query: { ...listQuery, include_groups: (include_groups ?? ['album', 'single']).join(',') },
          });
          return result({ ...fmt.artist(a), albums: page(albums, fmt.album) });
        }
        case 'playlist': {
          const p = await spotify<Obj>('GET', `/playlists/${ref.id}`, { query: { additional_types: 'track,episode' } });
          const out: Record<string, unknown> = { ...fmt.playlist(p) };
          try {
            const items =
              embeddedPage(p?.items ?? p?.tracks, childLimit, offset) ??
              (await spotify<Obj>('GET', `/playlists/${ref.id}/items`, { query: { ...listQuery, additional_types: 'track,episode' } }));
            out.items = page(items, (it) => ({ added_at: it.added_at, ...fmt.item(it.item ?? it.track) }));
          } catch (error) {
            if (!(error instanceof SpotifyApiError) || ![403, 404].includes(error.status)) throw error;
            out.items_unavailable = 'O Spotify não libera os itens desta playlist para esta conta.';
          }
          return result(out);
        }
        case 'show': {
          const s = await spotify<Obj>('GET', `/shows/${ref.id}`);
          const eps = await spotify<Obj>('GET', `/shows/${ref.id}/episodes`, { query: listQuery });
          return result({ ...fmt.show(s), episodes: page(eps, fmt.episode) });
        }
        case 'episode':
          return result({ ...fmt.episode(await spotify<Obj>('GET', `/episodes/${ref.id}`)) });
        case 'audiobook': {
          const b = await spotify<Obj>('GET', `/audiobooks/${ref.id}`);
          const chapters = await spotify<Obj>('GET', `/audiobooks/${ref.id}/chapters`, { query: listQuery });
          return result({ ...fmt.audiobook(b), description: b?.description?.slice(0, 300), chapters: page(chapters, fmt.chapter) });
        }
        case 'chapter':
          return result({ ...fmt.chapter(await spotify<Obj>('GET', `/chapters/${ref.id}`)) });
        default:
          throw new Error(`Tipo ${ref.type} não tem consulta de detalhes na Web API.`);
      }
    },
  );

  server.registerTool(
    'top_items',
    {
      title: 'Mais ouvidos',
      description: 'Artistas ou faixas mais ouvidos pelo usuário: short_term (~4 semanas), medium_term (~6 meses) ou long_term (~1 ano).',
      inputSchema: z.object({
        type: z.enum(['tracks', 'artists']),
        time_range: z.enum(['short_term', 'medium_term', 'long_term']).optional().describe('Período (padrão medium_term).'),
        limit: limitParam(50, 20),
        offset: offsetParam,
      }),
      annotations: READ_ONLY,
    },
    async ({ type, time_range, limit, offset }) => {
      const res = await spotify<Obj>('GET', `/me/top/${type}`, { query: { time_range: time_range ?? 'medium_term', limit: limit ?? 20, offset } });
      return result({ type, time_range: time_range ?? 'medium_term', ...page(res, fmt.item) });
    },
  );
}
