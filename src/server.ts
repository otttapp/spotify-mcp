import { McpServer } from '@modelcontextprotocol/server';

import { cancelPendingLogins } from './auth.js';
import { VERSION } from './config.js';
import { registerAccountTools } from './tools/account.js';
import { registerCatalogTools } from './tools/catalog.js';
import { registerLibraryTools } from './tools/library.js';
import { registerPlayerTools } from './tools/player.js';
import { registerPlaylistTools } from './tools/playlists.js';

const INSTRUCTIONS = [
  'Controla a conta Spotify do usuário (player, busca, biblioteca, playlists).',
  'Sem login, as tools pedem `login`, que abre o navegador para o usuário autorizar.',
  'Para tocar pelo nome: `search` e depois `play` com a URI. Itens aceitam URI, link do open.spotify.com ou ID.',
  'Controle de reprodução exige Premium e o app do Spotify aberto em algum dispositivo.',
  'Ao mostrar resultados ao usuário, inclua o link `url` do item.',
].join(' ');

export function createServer(): McpServer {
  const server = new McpServer({ name: 'spotify-mcp', version: VERSION }, { instructions: INSTRUCTIONS });
  registerAccountTools(server);
  registerPlayerTools(server);
  registerCatalogTools(server);
  registerLibraryTools(server);
  registerPlaylistTools(server);
  // Login pendente mantém um listener HTTP aberto; sem isto o processo não sairia quando o host fecha a conexão.
  server.server.onclose = () => cancelPendingLogins();
  return server;
}
