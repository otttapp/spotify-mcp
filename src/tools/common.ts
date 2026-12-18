import * as z from 'zod/v4';

import { device as formatDevice } from '../format.js';
import { spotify } from '../spotify.js';

export type ToolResult = {
  content: { type: 'text'; text: string }[];
  structuredContent: Record<string, unknown>;
};

export const result = (data: Record<string, unknown>): ToolResult => ({
  content: [{ type: 'text', text: JSON.stringify(data) }],
  structuredContent: data,
});

export const READ_ONLY = { readOnlyHint: true, openWorldHint: true } as const;
export const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: true } as const;
export const IDEMPOTENT_WRITE = { ...WRITE, idempotentHint: true } as const;
export const DESTRUCTIVE = { readOnlyHint: false, destructiveHint: true, openWorldHint: true } as const;

export const deviceParam = z
  .string()
  .min(1)
  .optional()
  .describe('ID ou nome do dispositivo (veja `devices`). Sem ele, usa o dispositivo ativo.');

interface DevicesResponse {
  devices?: Record<string, unknown>[];
}

export async function listDevices() {
  const res = await spotify<DevicesResponse>('GET', '/me/player/devices');
  return (res?.devices ?? []).map(formatDevice).filter((d): d is NonNullable<typeof d> => d !== null);
}

/** Aceita o ID do dispositivo ou o nome (exato, depois parcial, sem diferenciar maiúsculas). */
export async function resolveDevice(device?: string): Promise<string | undefined> {
  if (!device) return undefined;
  if (/^[0-9a-f]{40}$/i.test(device)) return device;
  const devices = await listDevices();
  const target = device.trim().toLowerCase();
  const byId = devices.find((d) => d.id === device);
  const exact = devices.find((d) => String(d.name).toLowerCase() === target);
  const partial = devices.filter((d) => String(d.name).toLowerCase().includes(target));
  const match = byId ?? exact ?? (partial.length === 1 ? partial[0] : undefined);
  if (!match?.id) {
    const available = devices.map((d) => `"${d.name}" (${d.type})`).join(', ') || 'nenhum — abra o app do Spotify em algum aparelho';
    const ambiguous = partial.length > 1 ? ' O nome bate com mais de um dispositivo.' : '';
    throw new Error(`Dispositivo "${device}" não encontrado.${ambiguous} Disponíveis: ${available}.`);
  }
  return match.id as string;
}

export const limitParam = (max: number, def: number) =>
  z.number().int().min(1).max(max).optional().describe(`Quantidade de itens (1 a ${max}, padrão ${def}).`);

export const offsetParam = z.number().int().min(0).optional().describe('Posição inicial para paginar (padrão 0).');
