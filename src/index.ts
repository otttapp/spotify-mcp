#!/usr/bin/env node
import { parseArgs } from 'node:util';

import { serveStdio } from '@modelcontextprotocol/server/stdio';

import { deleteToken, loadToken } from './auth.js';
import { configDir, missingClientIdMessage, redirectUri, resolveClientId, VERSION } from './config.js';
import { createServer } from './server.js';
import { currentUser, performLogin } from './tools/account.js';

const HELP = `spotify-mcp ${VERSION}

Uso:
  spotify-mcp                         inicia o servidor MCP em stdio (o que o OpenCode executa)
  spotify-mcp login [--client-id ID] [--timeout 180] [--no-browser]
  spotify-mcp status
  spotify-mcp logout

Arquivos em: ${configDir()}
Redirect URI a cadastrar no app do Spotify: ${redirectUri().href}
`;

async function cli(command: string, argv: string[]): Promise<number> {
  switch (command) {
    case 'login': {
      const { values } = parseArgs({
        args: argv,
        options: {
          'client-id': { type: 'string' },
          timeout: { type: 'string' },
          'no-browser': { type: 'boolean' },
        },
      });
      const timeout = values.timeout ? Number(values.timeout) : undefined;
      if (timeout !== undefined && (!Number.isInteger(timeout) || timeout < 30 || timeout > 600)) {
        throw new Error('--timeout deve ser um inteiro entre 30 e 600 segundos.');
      }
      const res = await performLogin(
        { client_id: values['client-id'], timeout_seconds: timeout, open_browser: !values['no-browser'] },
        (url) => console.log(`Abra no navegador para autorizar (se não abriu sozinho):\n${url}\n\nAguardando...`),
      );
      console.log(JSON.stringify(res, null, 2));
      return 0;
    }
    case 'status': {
      const client = await resolveClientId();
      const token = await loadToken();
      console.log(`Pasta: ${configDir()}`);
      console.log(`Redirect URI: ${redirectUri().href}`);
      console.log(`Client ID: ${client ? `${client.clientId} (${client.source})` : 'não configurado'}`);
      if (!client) console.log(`\n${missingClientIdMessage()}`);
      if (!token) {
        console.log('Login: não');
        return 1;
      }
      console.log(`Login: sim (autorizado em ${token.obtained_at})`);
      console.log(`Conta: ${JSON.stringify(await currentUser())}`);
      return 0;
    }
    case 'logout':
      console.log((await deleteToken()) ? 'Token apagado.' : 'Não havia token salvo.');
      return 0;
    case 'help':
    case '--help':
    case '-h':
      console.log(HELP);
      return 0;
    case '--version':
      console.log(VERSION);
      return 0;
    default:
      console.error(`Comando desconhecido: ${command}\n\n${HELP}`);
      return 2;
  }
}

const [command, ...rest] = process.argv.slice(2);
if (command) {
  cli(command, rest).then(
    (code) => process.exit(code),
    (error: Error) => {
      console.error(error.message);
      process.exit(1);
    },
  );
} else {
  const handle = serveStdio(createServer, { onerror: (error) => console.error(`[spotify-mcp] ${error.message}`) });
  const shutdown = () => void handle.close().finally(() => process.exit(0));
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  console.error(`[spotify-mcp] ${VERSION} pronto em stdio (dados em ${configDir()})`);
}
