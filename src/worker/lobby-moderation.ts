import { moderateText } from './moderation';
import type { CFEnv } from './types';

const mask = '\u2588\u2588\u2588\u2588';
const profanity = /\b(?:fuck(?:ing|ed|er|ers|s)?|motherfuck(?:er|ers|ing)?|shit(?:ty|head|s)?|assholes?|bitch(?:es)?)\b/giu;

export async function moderateLobbyMessage(env: CFEnv, input: string) {
  const text = input.replace(profanity, mask);
  const verdict = await moderateText(env, text);
  if (!verdict) return null;
  if (verdict.flagged) return { text: mask, masked: true };
  return { text, masked: text !== input };
}
