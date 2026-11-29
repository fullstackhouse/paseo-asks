import type { PaseoApi } from "@getpaseo/client";
import * as hostClient from "@getpaseo/plugin/client";

export type DictationStatus = "idle" | "starting" | "recording" | "transcribing" | "error";

export interface Dictation {
  readonly available: boolean;
  readonly unavailableReason?: string;
  readonly status: DictationStatus;
  readonly partialText: string;
  start(): Promise<void>;
  /** The final transcript; null when nothing was heard. */
  stop(): Promise<string | null>;
  cancel(): void;
}

// COMPAT(pluginDictation): FSH apps from fullstackhouse/paseo#317 export `useDictation`; typed
// locally until the npm SDK has it. Older apps leave it undefined and cards show no mic. Remove after 2027-05-01.
export const useDictation = (hostClient as { useDictation?: () => Dictation }).useDictation;

// COMPAT(pluginPanelSwipes): FSH apps from fullstackhouse/paseo#318 (`useBlockPanelSwipes`) stop phone swipes from opening the sidebar while the
// deck is up; typed locally until the npm SDK has it. Remove after 2027-05-01.
export const useBlockPanelSwipes = (hostClient as { useBlockPanelSwipes?: (blocked: boolean) => void }).useBlockPanelSwipes;

type Audio = { base64: string; mimeType: string };
type Speech = { synthesize(input: { text: string }): Promise<{ audio: Audio }> };

let playAudio: ((audio: Audio) => Promise<void>) | undefined;

/** Set from `contribute`: the client context's `playAudio`, which components can't reach otherwise. */
export function setPlayAudio(play: (audio: Audio) => Promise<void>): void {
  playAudio = play;
}

// COMPAT(speechSynthesis): FSH hosts with `server_info.features.speechSynthesis` give the Paseo API `speech.synthesize`;
// typed locally until the npm SDK has it. Remove after 2027-05-01.
export async function readAloud(paseo: PaseoApi, text: string): Promise<void> {
  const speech = (paseo as { speech?: Speech }).speech;
  if (!speech || !playAudio) throw new Error("Update Paseo to have asks read aloud.");
  const { audio } = await speech.synthesize({ text });
  await playAudio(audio);
}
