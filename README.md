# spotify-mcp

Servidor MCP local (stdio) para a Web API do Spotify no tier **Personal**. Controla o player, busca no catálogo, mexe na biblioteca e nas playlists da sua conta. Feito com o SDK TypeScript v2 do MCP (protocolo 2026-07-28, com fallback para clientes de 2025).

## Pré-requisitos

- Node 20 ou mais novo.
- Conta Spotify **Premium** no dono do app: sem ela, o tier Personal recusa todas as chamadas com 403. O controle de reprodução também exige Premium.
- Um app no [Spotify Developer Dashboard](https://developer.spotify.com/dashboard).

## Configuração (uma vez)

1. No Dashboard, crie um app marcando **Web API**.
2. Em **Redirect URIs**, cadastre exatamente `http://127.0.0.1:8888/callback`. O Spotify não aceita `localhost`. Se a porta 8888 estiver ocupada, o servidor usa outra porta sozinho, o que o PKCE permite.
3. Copie o **Client ID** do app. Ele não é segredo, porque o fluxo PKCE não usa Client Secret.
4. Faça o login de um destes jeitos:
   - no assistente: "faça login no Spotify com o client id `<ID>`" (tool `login`);
   - no terminal: `npm run login -- --client-id <ID>`.

O navegador abre, você aprova, e o token fica salvo em `%APPDATA%\spotify-mcp\token.json` (ou `~/.config/spotify-mcp` fora do Windows). O Client ID fica em `config.json`, na mesma pasta. O refresh token vale 180 dias. Depois disso, ou se você revogar o acesso, as tools pedem `login` de novo.

Para usar com outra conta Spotify, adicione o e-mail dela em **User Management** do app (até 5 contas).

## Tools

| Grupo | Tools |
| - | - |
| Conta | `login`, `auth_status`, `logout` |
| Player | `playback_state`, `devices`, `play`, `pause`, `next`, `previous`, `seek`, `set_volume`, `set_shuffle`, `set_repeat`, `transfer_playback`, `queue`, `add_to_queue`, `recently_played` |
| Catálogo | `search`, `get_item`, `top_items` |
| Biblioteca | `library_list`, `library_save`, `library_remove`, `library_contains` |
| Playlists | `playlist_create`, `playlist_update`, `playlist_add`, `playlist_remove`, `playlist_reorder`, `playlist_replace` |

Os itens podem ser passados como URI (`spotify:track:…`), link do `open.spotify.com` ou ID. Os dispositivos podem ser indicados pelo ID ou pelo nome. Se não houver dispositivo ativo, `play` escolhe um disponível.

## Comportamentos

- **Token**: é renovado antes de vencer e também quando a API devolve 401. Como o refresh token do Spotify muda a cada renovação, ela acontece sob uma trava de arquivo, relendo o disco. Assim, vários processos (OpenCode, CLI, outro cliente MCP) podem usar o mesmo login.
- **Limites**: num 429 comum, o servidor espera o `Retry-After` (até 15 s) e tenta de novo até 3 vezes. Num `QUOTA_EXCEEDED` ele para sem repetir, porque a cota do tier Personal é contada por conta de desenvolvedor.
- **Busca**: o Spotify limita `search` a 10 resultados por tipo. Para ver mais, use `offset`.

## Desenvolvimento

```sh
npm install
npm run build
npm test        # sobe um Spotify simulado e testa protocolo, login PKCE, renovação concorrente, 401/429/quota e player
npm run status  # mostra a configuração e a conta conectada
```

Variáveis opcionais: `SPOTIFY_CLIENT_ID` (tem prioridade sobre o `config.json`), `SPOTIFY_REDIRECT_URI` (outro loopback), `SPOTIFY_MCP_HOME` (outra pasta de dados). As variáveis `SPOTIFY_MCP_API_BASE` e `SPOTIFY_MCP_ACCOUNTS_BASE` existem só para os testes.

## Política do Spotify

A [Developer Policy](https://developer.spotify.com/personal/documentation/policy) do Spotify, seção III, proíbe criar "an agent or assistant (including any AI agent or AI assistant)" que controle o Spotify (item 3), e também proíbe "ingest Spotify Content into a machine learning or AI model" (item 14). Um servidor MCP ligado a um assistente de IA esbarra nesses dois itens. Quem usa este projeto aceita o risco de o Spotify suspender o app ou a conta de desenvolvedor.
