import * as hostClient from "@getpaseo/plugin/client";

export type VoicePhase = "off" | "starting" | "listening" | "thinking" | "speaking" | "stopping";

export interface VoiceMode {
  readonly available: boolean;
  readonly unavailableReason?: string;
  readonly active: boolean;
  readonly phase: VoicePhase;
  readonly muted: boolean;
  start(): Promise<void>;
  stop(): Promise<void>;
  toggleMute(): void;
}

// COMPAT(pluginVoiceMode): FSH apps from fullstackhouse/paseo#316 export `useVoiceMode`; typed
// locally until the npm SDK has it. Older apps leave it undefined and the card shows no mic. Remove after 2027-05-01.
export const useVoiceMode = (hostClient as { useVoiceMode?: (agentId: string) => VoiceMode }).useVoiceMode;

export const PHASE_LABELS: Record<VoicePhase, string> = {
  off: "Talk",
  starting: "Starting…",
  listening: "Listening",
  thinking: "Thinking",
  speaking: "Speaking",
  stopping: "Stopping…",
};
