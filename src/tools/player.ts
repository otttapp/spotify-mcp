import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';

import * as fmt from '../format.js';
import { spotify, SpotifyApiError } from '../spotify.js';
import { parseRef, parseRefs } from '../uri.js';
import { deviceParam, IDEMPOTENT_WRITE, limitParam, listDevices, READ_ONLY, resolveDevice, result, WRITE } from './common.js';

type Obj = Record<string, any>;

const PREMIUM_NOTE = ' Exige Spotify Premium e o app do Spotify aberto em algum dispositivo.';

/** Envia o comando; se não houver dispositivo ativo e nenhum foi indicado, escolhe um disponível e repete. */
async function playerCommand(
  method: 'PUT' | 'POST',
  path: string,
  device: string | undefined,
  options: { query?: Record<string, string | number | boolean | undefined>; body?: unknown } = {},
) {
  const deviceId = await resolveDevice(device);
  try {
    await spotify(method, path, { query: { ...options.query, device_id: deviceId }, body: options.body });
    return deviceId;
  } catch (error) {
    if (!(error instanceof SpotifyApiError) || error.reason !== 'NO_ACTIVE_DEVICE' || deviceId) throw error;
    const devices = await listDevices();
    const fallback = devices.find((d) => d.is_active) ?? devices.find((d) => !d.is_restricted);
    if (!fallback?.id) {
      throw new Error('Nenhum dispositivo disponível. Abra o app do Spotify (celular, computador ou web player) e tente de novo.');
    }
    await spotify(method, path, { query: { ...options.query, device_id: fallback.id as string }, body: options.body });
    return fallback.id as string;
  }
}

export function registerPlayerTools(server: McpServer) {
  server.registerTool(
    'playback_state',
    {
      title: 'O que está tocando',
      description: 'Estado da reprodução: faixa ou episódio atual, progresso, dispositivo, aleatório, repetição e contexto (álbum/playlist).',
      annotations: READ_ONLY,
    },
    async () => {
      const state = await spotify<Obj>('GET', '/me/player', { query: { additional_types: 'track,episode' } });
      if (!state) return result({ is_playing: false, message: 'Nada tocando agora e nenhum dispositivo ativo.' });
      return result({
        is_playing: state.is_playing,
        item: fmt.item(state.item),
        progress: fmt.duration(state.progress_ms),
        progress_ms: state.progress_ms,
        device: fmt.device(state.device),
        shuffle: state.shuffle_state,
        repeat: state.repeat_state,
        context: fmt.context(state.context),
        currently_playing_type: state.currently_playing_type,
      });
    },
  );

  server.registerTool(
    'devices',
    {
      title: 'Dispositivos',
      description: 'Lista os dispositivos Spotify Connect disponíveis (celular, computador, caixa de som) e qual está ativo.',
      annotations: READ_ONLY,
    },
    async () => result({ devices: await listDevices() }),
  );

  server.registerTool(
    'play',
    {
      title: 'Tocar ou retomar',
      description:
        'Toca faixas/episódios (uris) ou um contexto (álbum, playlist, artista, podcast). Sem argumentos, retoma a reprodução. ' +
        'Para tocar algo pelo nome, use `search` antes e passe a URI.' +
        PREMIUM_NOTE,
      inputSchema: z.object({
        uris: z.array(z.string()).min(1).max(100).optional().describe('Faixas ou episódios a tocar, em ordem (URI, link ou ID de faixa).'),
        context: z.string().optional().describe('Álbum, playlist, artista ou podcast a tocar (URI ou link). Não combine com uris.'),
        offset_position: z.number().int().min(0).optional().describe('Começar nesta posição (0 = primeira) do álbum ou playlist.'),
        offset_uri: z.string().optional().describe('Começar nesta faixa do álbum ou playlist (URI ou link).'),
        position_ms: z.number().int().min(0).optional().describe('Começar neste ponto da primeira faixa, em milissegundos.'),
        device: deviceParam,
      }),
      annotations: WRITE,
    },
    async (args) => {
      if (args.uris && args.context) throw new Error('Use uris ou context, não os dois.');
      if ((args.offset_position !== undefined || args.offset_uri) && !args.context) {
        throw new Error('offset_position/offset_uri só valem junto com context (álbum ou playlist).');
      }
      const body: Obj = {};
      if (args.uris) body.uris = parseRefs(args.uris, ['track', 'episode'], 'track').map((r) => r.uri);
      if (args.context) body.context_uri = parseRef(args.context, ['album', 'playlist', 'artist', 'show', 'audiobook']).uri;
      if (args.offset_uri) body.offset = { uri: parseRef(args.offset_uri, ['track', 'episode'], 'track').uri };
      else if (args.offset_position !== undefined) body.offset = { position: args.offset_position };
      if (args.position_ms !== undefined) body.position_ms = args.position_ms;

      const hasBody = Object.keys(body).length > 0;
      const deviceId = await playerCommand('PUT', '/me/player/play', args.device, { body: hasBody ? body : undefined });
      return result({
        ok: true,
        action: hasBody ? 'tocando' : 'retomado',
        context: body.context_uri,
        uris: body.uris,
        device_id: deviceId,
        note: 'O estado leva cerca de 1 s para refletir em `playback_state`.',
      });
    },
  );

  server.registerTool(
    'pause',
    { title: 'Pausar', description: 'Pausa a reprodução.' + PREMIUM_NOTE, inputSchema: z.object({ device: deviceParam }), annotations: IDEMPOTENT_WRITE },
    async ({ device }) => {
      await playerCommand('PUT', '/me/player/pause', device);
      return result({ ok: true, action: 'pausado' });
    },
  );

  server.registerTool(
    'next',
    { title: 'Próxima', description: 'Pula para a próxima faixa da fila.' + PREMIUM_NOTE, inputSchema: z.object({ device: deviceParam }), annotations: WRITE },
    async ({ device }) => {
      await playerCommand('POST', '/me/player/next', device);
      return result({ ok: true, action: 'próxima' });
    },
  );

  server.registerTool(
    'previous',
    {
      title: 'Anterior',
      description: 'Volta para a faixa anterior.' + PREMIUM_NOTE,
      inputSchema: z.object({ device: deviceParam }),
      annotations: WRITE,
    },
    async ({ device }) => {
      await playerCommand('POST', '/me/player/previous', device);
      return result({ ok: true, action: 'anterior' });
    },
  );

  server.registerTool(
    'seek',
    {
      title: 'Ir para posição',
      description: 'Vai para um ponto da faixa atual.' + PREMIUM_NOTE,
      inputSchema: z.object({
        position_ms: z.number().int().min(0).describe('Posição em milissegundos (ex.: 90000 = 1:30).'),
        device: deviceParam,
      }),
      annotations: IDEMPOTENT_WRITE,
    },
    async ({ position_ms, device }) => {
      await playerCommand('PUT', '/me/player/seek', device, { query: { position_ms } });
      return result({ ok: true, position: fmt.duration(position_ms) });
    },
  );

  server.registerTool(
    'set_volume',
    {
      title: 'Volume',
      description: 'Define o volume (0 a 100). Alguns dispositivos, como celulares, não aceitam.' + PREMIUM_NOTE,
      inputSchema: z.object({ volume_percent: z.number().int().min(0).max(100), device: deviceParam }),
      annotations: IDEMPOTENT_WRITE,
    },
    async ({ volume_percent, device }) => {
      await playerCommand('PUT', '/me/player/volume', device, { query: { volume_percent } });
      return result({ ok: true, volume_percent });
    },
  );

  server.registerTool(
    'set_shuffle',
    {
      title: 'Aleatório',
      description: 'Liga ou desliga o modo aleatório.' + PREMIUM_NOTE,
      inputSchema: z.object({ state: z.boolean().describe('true liga, false desliga.'), device: deviceParam }),
      annotations: IDEMPOTENT_WRITE,
    },
    async ({ state, device }) => {
      await playerCommand('PUT', '/me/player/shuffle', device, { query: { state } });
      return result({ ok: true, shuffle: state });
    },
  );

  server.registerTool(
    'set_repeat',
    {
      title: 'Repetição',
      description: 'Modo de repetição: track (repete a faixa), context (repete álbum/playlist) ou off.' + PREMIUM_NOTE,
      inputSchema: z.object({ state: z.enum(['track', 'context', 'off']), device: deviceParam }),
      annotations: IDEMPOTENT_WRITE,
    },
    async ({ state, device }) => {
      await playerCommand('PUT', '/me/player/repeat', device, { query: { state } });
      return result({ ok: true, repeat: state });
    },
  );

  server.registerTool(
    'transfer_playback',
    {
      title: 'Mudar de dispositivo',
      description: 'Transfere a reprodução para outro dispositivo (ID ou nome, veja `devices`).' + PREMIUM_NOTE,
      inputSchema: z.object({
        device: z.string().min(1).describe('ID ou nome do dispositivo de destino.'),
        play: z.boolean().optional().describe('true começa a tocar no destino; false/omitido mantém o estado atual.'),
      }),
      annotations: IDEMPOTENT_WRITE,
    },
    async ({ device, play }) => {
      const deviceId = await resolveDevice(device);
      await spotify('PUT', '/me/player', { body: { device_ids: [deviceId], play: play ?? false } });
      return result({ ok: true, device_id: deviceId });
    },
  );

  server.registerTool(
    'queue',
    {
      title: 'Fila',
      description: 'Mostra a faixa atual e as próximas da fila.',
      inputSchema: z.object({ limit: limitParam(50, 20) }),
      annotations: READ_ONLY,
    },
    async ({ limit }) => {
      const q = await spotify<Obj>('GET', '/me/player/queue');
      const upcoming = (q?.queue ?? []) as Obj[];
      return result({
        currently_playing: fmt.item(q?.currently_playing),
        queue: upcoming.slice(0, limit ?? 20).map(fmt.item),
        queue_total: upcoming.length,
      });
    },
  );

  server.registerTool(
    'add_to_queue',
    {
      title: 'Adicionar à fila',
      description: 'Põe uma faixa ou episódio no fim da fila.' + PREMIUM_NOTE,
      inputSchema: z.object({ uri: z.string().describe('Faixa ou episódio (URI, link ou ID de faixa).'), device: deviceParam }),
      annotations: WRITE,
    },
    async ({ uri, device }) => {
      const ref = parseRef(uri, ['track', 'episode'], 'track');
      await playerCommand('POST', '/me/player/queue', device, { query: { uri: ref.uri } });
      return result({ ok: true, queued: ref.uri });
    },
  );

  server.registerTool(
    'recently_played',
    {
      title: 'Tocadas recentemente',
      description: 'Faixas tocadas recentemente, da mais nova para a mais antiga (só faixas; podcasts não entram).',
      inputSchema: z.object({
        limit: limitParam(50, 20),
        before: z.number().int().optional().describe('Só antes deste instante (epoch em ms). Use o `next_before` da resposta anterior para paginar.'),
        after: z.number().int().optional().describe('Só depois deste instante (epoch em ms). Não combine com before.'),
      }),
      annotations: READ_ONLY,
    },
    async ({ limit, before, after }) => {
      if (before !== undefined && after !== undefined) throw new Error('Use before ou after, não os dois.');
      const page = await spotify<Obj>('GET', '/me/player/recently-played', { query: { limit: limit ?? 20, before, after } });
      const items = ((page?.items ?? []) as Obj[]).map((it) => ({ played_at: it.played_at, ...fmt.track(it.track), context: fmt.context(it.context) ?? undefined }));
      return result({ items, next_before: page?.cursors?.before ? Number(page.cursors.before) : undefined });
    },
  );
}
