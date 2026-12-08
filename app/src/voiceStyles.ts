export const VOICE_STYLE_PRESETS = [
  { value: "natural", label: "Natural (expressive)" },
  { value: "energetic", label: "Energetic & upbeat" },
  { value: "warm", label: "Warm & storytelling" },
  { value: "calm", label: "Calm & reassuring" },
  { value: "dramatic", label: "Dramatic & cinematic" },
  { value: "casual", label: "Casual & conversational" },
  { value: "neutral", label: "Neutral (flat)" },
  { value: "custom", label: "Custom direction…" },
] as const;

export type VoiceStyleChoice = (typeof VOICE_STYLE_PRESETS)[number]["value"];

const PRESET_VALUES = new Set<string>(VOICE_STYLE_PRESETS.filter((p) => p.value !== "custom").map((p) => p.value));

export function isPresetVoiceStyle(v: string): boolean {
  return PRESET_VALUES.has(v.trim().toLowerCase());
}
