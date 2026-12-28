/**
 * Text embeddings from Neon AI Gateway. Off (returns null) until both
 * NEON_AI_GATEWAY_BASE_URL and NEON_AI_GATEWAY_TOKEN are set as secrets.
 * Only public event/club text, search terms and a course/college/interests
 * line are ever sent: no names, emails or ids.
 */
import type { CFEnv } from '../types';

export const EMBEDDING_MODEL = 'qwen3-embedding-0-6b';
const BATCH = 100;

export const embeddingsConfigured = (env: CFEnv): boolean =>
  Boolean(env.NEON_AI_GATEWAY_BASE_URL && env.NEON_AI_GATEWAY_TOKEN);

export async function embed(env: CFEnv, texts: string[], timeoutMs = 20_000): Promise<number[][] | null> {
  if (!embeddingsConfigured(env) || texts.length === 0) return null;
  const base = env.NEON_AI_GATEWAY_BASE_URL!.replace(/\/+$/, '').replace(/\/v1$/, '');
  const out: number[][] = [];
  for (let i = 0; i < texts.length; i += BATCH) {
    const res = await fetch(`${base}/v1/embeddings`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.NEON_AI_GATEWAY_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: EMBEDDING_MODEL, input: texts.slice(i, i + BATCH) }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`Embedding request failed with ${res.status}`);
    const body = (await res.json()) as { data: { index: number; embedding: number[] }[] };
    out.push(...[...body.data].sort((a, b) => a.index - b.index).map((d) => d.embedding));
  }
  return out;
}

/** pgvector's text form, passed as a parameter and cast with ::vector. */
export const toVector = (values: number[]): string => `[${values.join(',')}]`;
