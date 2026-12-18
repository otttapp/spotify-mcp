export const SPOTIFY_TYPES = ['track', 'album', 'artist', 'playlist', 'show', 'episode', 'audiobook', 'chapter', 'user'] as const;
export type SpotifyType = (typeof SPOTIFY_TYPES)[number];

export interface SpotifyRef {
  type: SpotifyType;
  id: string;
  uri: string;
}

const BASE62_ID = /^[A-Za-z0-9]{22}$/;
const isType = (value: string): value is SpotifyType => (SPOTIFY_TYPES as readonly string[]).includes(value);

/**
 * Aceita URI (`spotify:track:ID`), link (`https://open.spotify.com/intl-pt/track/ID?si=…`)
 * ou o ID puro quando `defaultType` é informado.
 */
export function parseRef(input: string, allowed: readonly SpotifyType[], defaultType?: SpotifyType): SpotifyRef {
  const raw = input.trim();
  let type: string | undefined;
  let id: string | undefined;

  if (raw.startsWith('spotify:')) {
    const parts = raw.split(':');
    // formato antigo: spotify:user:<dono>:playlist:<id>
    if (parts.length === 5 && parts[1] === 'user' && parts[3] === 'playlist') {
      type = 'playlist';
      id = parts[4];
    } else if (parts.length === 3) {
      type = parts[1];
      id = parts[2];
    }
  } else if (/^https?:\/\//i.test(raw)) {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw new Error(`Link inválido: "${input}".`);
    }
    if (!/(^|\.)spotify\.com$/i.test(url.hostname)) throw new Error(`O link não é do Spotify: "${input}".`);
    const segments = url.pathname.split('/').filter(Boolean).filter((s) => !/^intl-/i.test(s) && s !== 'embed');
    const idx = segments.findIndex(isType);
    if (idx >= 0) {
      type = segments[idx];
      id = segments[idx + 1];
    }
  } else if (defaultType && BASE62_ID.test(raw)) {
    type = defaultType;
    id = raw;
  }

  if (!type || !id || !isType(type)) {
    const hint = defaultType ? `, link do open.spotify.com ou ID de ${defaultType}` : ' ou link do open.spotify.com';
    throw new Error(`Não reconheci "${input}" como item do Spotify. Use URI (spotify:${defaultType ?? 'track'}:ID)${hint}.`);
  }
  if (!allowed.includes(type)) {
    throw new Error(`"${input}" é do tipo ${type}; aqui só vale: ${allowed.join(', ')}.`);
  }
  if (type !== 'user' && !BASE62_ID.test(id)) throw new Error(`ID do Spotify inválido em "${input}".`);
  return { type, id, uri: `spotify:${type}:${id}` };
}

export const parseRefs = (inputs: readonly string[], allowed: readonly SpotifyType[], defaultType?: SpotifyType) =>
  inputs.map((value) => parseRef(value, allowed, defaultType));
