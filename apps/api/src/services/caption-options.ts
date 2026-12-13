/**
 * Auto captions (plan C20b): which speech-to-text providers this server has,
 * and the languages offered. No imports, so the design service can include
 * them in what it sends the editor without a circular import.
 */

export type CaptionProvider = "deepgram" | "whisper";
export type CaptionLanguage = { code: string; label: string };

/** The languages offered ("auto": the provider works it out). */
export const CAPTION_LANGUAGES: CaptionLanguage[] = [
  { code: "auto", label: "Detect the language" },
  { code: "en", label: "English" },
  { code: "ur", label: "Urdu" },
  { code: "hi", label: "Hindi" },
  { code: "ar", label: "Arabic" },
  { code: "es", label: "Spanish" },
  { code: "fr", label: "French" },
  { code: "de", label: "German" },
  { code: "pt", label: "Portuguese" },
  { code: "it", label: "Italian" },
  { code: "nl", label: "Dutch" },
  { code: "tr", label: "Turkish" },
  { code: "id", label: "Indonesian" },
  { code: "ru", label: "Russian" },
  { code: "ja", label: "Japanese" },
];

/** What Deepgram's model covers well (DEEPGRAM_MODEL, default nova-3); anything else goes to Whisper. */
export const DEEPGRAM_LANGS = new Set(["en", "es", "fr", "de", "hi", "pt", "it", "nl", "ru", "ja"]);

/** Where Whisper runs. */
export type WhisperHost = "groq" | "openai";

/**
 * The hosts that can run Whisper here, in the order tried: Groq first
 * (`GROQ_API_KEY`: a free tier, then about $0.11 an hour, and the larger
 * whisper-large-v3 model), then OpenAI (`OPENAI_API_KEY`, also used for
 * images). With both, a busy or failing Groq falls back to OpenAI.
 */
export const whisperHosts = (): WhisperHost[] => [...(process.env.GROQ_API_KEY ? (["groq"] as const) : []), ...(process.env.OPENAI_API_KEY ? (["openai"] as const) : [])];

/** Each provider is available when a key for it is set. */
export const captionProviders = () => ({ deepgram: Boolean(process.env.DEEPGRAM_API_KEY), whisper: whisperHosts().length > 0 });
