// Reduz os objetos da Web API ao que interessa ao modelo. O link `url` acompanha cada item
// porque a política do Spotify pede link de volta para o conteúdo sempre que metadados são exibidos.

type Obj = Record<string, any> | null | undefined;

export function duration(ms: unknown): string | undefined {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return undefined;
  const total = Math.round(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

const names = (list: Obj[] | undefined) => (list ?? []).map((a) => a?.name).filter(Boolean).join(', ') || undefined;
const url = (o: Obj) => o?.external_urls?.spotify as string | undefined;
const truncate = (text: unknown, max = 300) =>
  typeof text === 'string' && text ? (text.length > max ? `${text.slice(0, max)}…` : text) : undefined;

export function track(t: Obj) {
  if (!t) return null;
  if (t.type === 'episode') return episode(t);
  return {
    type: 'track',
    name: t.name,
    artists: names(t.artists),
    album: t.album?.name,
    release_date: t.album?.release_date,
    duration: duration(t.duration_ms),
    explicit: t.explicit || undefined,
    is_local: t.is_local || undefined,
    is_playable: t.is_playable === false ? false : undefined,
    uri: t.uri,
    url: url(t),
  };
}

export function album(a: Obj) {
  if (!a) return null;
  return {
    type: 'album',
    name: a.name,
    artists: names(a.artists),
    album_type: a.album_type,
    album_group: a.album_group,
    release_date: a.release_date,
    total_tracks: a.total_tracks,
    label: a.label,
    uri: a.uri,
    url: url(a),
  };
}

export function artist(a: Obj) {
  if (!a) return null;
  return {
    type: 'artist',
    name: a.name,
    genres: a.genres?.length ? a.genres : undefined,
    uri: a.uri,
    url: url(a),
  };
}

export function playlist(p: Obj) {
  if (!p) return null;
  const ref = p.items ?? p.tracks;
  return {
    type: 'playlist',
    name: p.name,
    owner: p.owner?.display_name ?? p.owner?.id,
    owner_id: p.owner?.id,
    description: truncate(p.description),
    public: p.public,
    collaborative: p.collaborative || undefined,
    total_items: ref?.total,
    snapshot_id: p.snapshot_id,
    uri: p.uri,
    url: url(p),
  };
}

export function show(s: Obj) {
  if (!s) return null;
  return {
    type: 'show',
    name: s.name,
    publisher: s.publisher,
    description: truncate(s.description),
    total_episodes: s.total_episodes,
    uri: s.uri,
    url: url(s),
  };
}

export function episode(e: Obj) {
  if (!e) return null;
  return {
    type: 'episode',
    name: e.name,
    show: e.show?.name,
    release_date: e.release_date,
    duration: duration(e.duration_ms),
    description: truncate(e.description, 200),
    resume_point: e.resume_point?.fully_played ? 'ouvido' : duration(e.resume_point?.resume_position_ms) || undefined,
    uri: e.uri,
    url: url(e),
  };
}

export function audiobook(b: Obj) {
  if (!b) return null;
  return {
    type: 'audiobook',
    name: b.name,
    authors: names(b.authors),
    narrators: names(b.narrators),
    publisher: b.publisher,
    total_chapters: b.total_chapters,
    uri: b.uri,
    url: url(b),
  };
}

export function chapter(c: Obj) {
  if (!c) return null;
  return {
    type: 'chapter',
    name: c.name,
    audiobook: c.audiobook?.name,
    chapter_number: c.chapter_number,
    duration: duration(c.duration_ms),
    uri: c.uri,
    url: url(c),
  };
}

export function device(d: Obj) {
  if (!d) return null;
  return {
    id: d.id,
    name: d.name,
    type: d.type,
    is_active: d.is_active,
    volume_percent: d.volume_percent,
    supports_volume: d.supports_volume,
    is_restricted: d.is_restricted || undefined,
  };
}

export function context(c: Obj) {
  if (!c) return null;
  return { type: c.type, uri: c.uri, url: url(c) };
}

export function item(x: Obj): Record<string, unknown> | null {
  if (!x) return null;
  switch (x.type) {
    case 'track':
      return track(x);
    case 'album':
      return album(x);
    case 'artist':
      return artist(x);
    case 'playlist':
      return playlist(x);
    case 'show':
      return show(x);
    case 'episode':
      return episode(x);
    case 'audiobook':
      return audiobook(x);
    case 'chapter':
      return chapter(x);
    default:
      return { type: x.type, name: x.name, uri: x.uri, url: url(x) };
  }
}

/** Próximo offset de uma página, ou undefined na última. */
export function nextOffset(page: Obj): number | undefined {
  if (!page?.next) return undefined;
  return (page.offset ?? 0) + (page.limit ?? page.items?.length ?? 0);
}
