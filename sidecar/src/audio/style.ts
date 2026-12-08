export const VOICE_STYLE_PRESETS = ["natural", "energetic", "warm", "calm", "dramatic", "casual", "neutral"] as const;
export type VoiceStylePreset = (typeof VOICE_STYLE_PRESETS)[number];
export const DEFAULT_VOICE_STYLE: VoiceStylePreset = "natural";

export interface ElevenLabsV2Settings {
  stability: number;
  similarity_boost: number;
  style: number;
  use_speaker_boost: boolean;
}

interface PresetSpec {
  gemini: string | undefined;
  elevenStability: 0 | 0.5 | 1;
  elevenTag: string | undefined;
  elevenV2: ElevenLabsV2Settings;
}

const PRESETS: Record<VoiceStylePreset, PresetSpec> = {
  natural: {
    gemini: "warm, natural, expressive conversational delivery with lively intonation",
    elevenStability: 0.5,
    elevenTag: "warmly",
    elevenV2: { stability: 0.4, similarity_boost: 0.75, style: 0.35, use_speaker_boost: true },
  },
  energetic: {
    gemini: "upbeat, energetic, enthusiastic delivery with dynamic pitch and emphasis",
    elevenStability: 0,
    elevenTag: "excited",
    elevenV2: { stability: 0.3, similarity_boost: 0.75, style: 0.6, use_speaker_boost: true },
  },
  warm: {
    gemini: "warm, friendly, engaging storytelling tone with natural gentle pauses",
    elevenStability: 0.5,
    elevenTag: "warmly",
    elevenV2: { stability: 0.4, similarity_boost: 0.75, style: 0.4, use_speaker_boost: true },
  },
  calm: {
    gemini: "calm, clear, reassuring narration with gentle warmth",
    elevenStability: 0.5,
    elevenTag: "calmly",
    elevenV2: { stability: 0.5, similarity_boost: 0.75, style: 0.25, use_speaker_boost: true },
  },
  dramatic: {
    gemini: "dramatic, cinematic, emotionally rich delivery with expressive pauses and contrast",
    elevenStability: 0,
    elevenTag: "dramatically",
    elevenV2: { stability: 0.28, similarity_boost: 0.75, style: 0.65, use_speaker_boost: true },
  },
  casual: {
    gemini: "relaxed, casual, conversational delivery like talking to a close friend",
    elevenStability: 0,
    elevenTag: "casually",
    elevenV2: { stability: 0.35, similarity_boost: 0.75, style: 0.45, use_speaker_boost: true },
  },
  neutral: {
    gemini: undefined,
    elevenStability: 1,
    elevenTag: undefined,
    elevenV2: { stability: 0.65, similarity_boost: 0.75, style: 0, use_speaker_boost: true },
  },
};

function findPreset(style?: string): { preset?: VoiceStylePreset; raw: string } {
  const raw = (style ?? DEFAULT_VOICE_STYLE).trim();
  if (!raw) return { preset: DEFAULT_VOICE_STYLE, raw: DEFAULT_VOICE_STYLE };
  const lower = raw.toLowerCase();
  if (lower in PRESETS) return { preset: lower as VoiceStylePreset, raw };
  return { raw };
}

/** Map a preset or custom direction to a Gemini `speech_metadata.style` string (`undefined` for neutral). */
export function resolveGeminiStyle(style?: string): string | undefined {
  const { preset, raw } = findPreset(style);
  return preset ? PRESETS[preset].gemini : raw;
}

/** Map a preset or custom direction to ElevenLabs `eleven_v3` stability + tag and `eleven_multilingual_v2` settings. */
export function resolveElevenLabsStyle(style?: string): {
  stability: 0 | 0.5 | 1;
  tag?: string;
  v2: ElevenLabsV2Settings;
} {
  const { preset, raw } = findPreset(style);
  if (preset) {
    const p = PRESETS[preset];
    return { stability: p.elevenStability, tag: p.elevenTag, v2: p.elevenV2 };
  }
  const clean = raw.replace(/[\[\]]/g, "").trim();
  return {
    stability: 0.5,
    tag: clean || undefined,
    v2: PRESETS.natural.elevenV2,
  };
}

/** Prepend an ElevenLabs v3 audio tag unless no tag is set or the text already opens with one. */
export function applyElevenLabsTag(text: string, tag?: string): string {
  if (!tag || text.trimStart().startsWith("[")) return text;
  return `[${tag}] ${text}`;
}

/** Remove ElevenLabs `[...]` audio tags so legacy v2 models do not read them aloud. */
export function stripElevenLabsTags(text: string): string {
  return text
    .replace(/\[[^\[\]\n]{1,120}\]/g, " ")
    .split("\n")
    .map((line) => line.replace(/[ \t]{2,}/g, " ").trim())
    .join("\n")
    .trim();
}
