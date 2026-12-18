import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function errnoCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error ? String((error as { code: unknown }).code) : undefined;
}

export async function readJson<T>(file: string): Promise<T | null> {
  let text: string;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return null;
    throw error;
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`O arquivo ${file} está corrompido (JSON inválido). Apague-o ou rode \`logout\` e faça login de novo.`);
  }
}

/** Grava em arquivo temporário e renomeia, para que outro processo nunca leia um JSON pela metade. */
export async function writeJsonAtomic(file: string, data: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.rename(tmp, file);
      return;
    } catch (error) {
      // No Windows o rename falha enquanto outro processo está lendo o destino.
      const code = errnoCode(error);
      if (attempt < 20 && (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES')) {
        await sleep(50);
        continue;
      }
      await fs.rm(tmp, { force: true });
      throw error;
    }
  }
}

export async function removeFile(file: string): Promise<boolean> {
  try {
    await fs.unlink(file);
    return true;
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return false;
    throw error;
  }
}

const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 20_000;

/** Trava entre processos por criação exclusiva de arquivo. Trava com mais de 30 s é considerada abandonada. */
export async function withFileLock<T>(lockPath: string, fn: () => Promise<T>): Promise<T> {
  await fs.mkdir(path.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + LOCK_WAIT_MS;
  let handle: fs.FileHandle | undefined;
  while (!handle) {
    try {
      handle = await fs.open(lockPath, 'wx');
    } catch (error) {
      if (errnoCode(error) !== 'EEXIST') throw error;
      try {
        const stat = await fs.stat(lockPath);
        if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
          await removeFile(lockPath);
          continue;
        }
      } catch (statError) {
        if (errnoCode(statError) !== 'ENOENT') throw statError;
        continue;
      }
      if (Date.now() > deadline) {
        throw new Error(`Não foi possível obter a trava ${lockPath} em ${LOCK_WAIT_MS / 1000} s (outro processo renovando o token?).`);
      }
      await sleep(100);
    }
  }
  try {
    await handle.writeFile(`${process.pid} ${new Date().toISOString()}`);
    return await fn();
  } finally {
    await handle.close();
    await removeFile(lockPath);
  }
}
