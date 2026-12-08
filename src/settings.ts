import AsyncStorage from '@react-native-async-storage/async-storage';
import Constants from 'expo-constants';
import { Platform } from 'react-native';

const MODEL_KEY = 'dollypocket.model';
// ".v2": the default flipped from off to on, and anyone who'd already pressed
// Save in Settings had an explicit "false" stored under the old key, which
// would have silently overridden the new default. A fresh key means everyone
// starts from the new default (on) and can still turn it off.
const TTS_ENABLED_KEY = 'dollypocket.ttsEnabled.v2';
const KNOWLEDGE_ENABLED_KEY = 'dollypocket.knowledgeEnabled';

export const DEFAULT_MODEL = 'qwen2.5:3b';

// When running via Expo on the same Mac that hosts Ollama, the dev server's
// host IP (from the Metro/Expo manifest) is the phone's route back to that Mac.
function guessHost(): string | undefined {
  const hostUri =
    Constants.expoConfig?.hostUri ?? (Constants as any).manifest2?.extra?.expoGo?.debuggerHost;
  return hostUri?.split(':')[0];
}

// Server URLs are auto-detected only, not user-editable (see Settings' Tech
// Specs panel, which shows these read-only rather than as input fields).
//
// The production web build is served by server/static-server.mjs, which
// forwards these paths to the servers beside it, so the app calls the address
// it was loaded from: the kiosk's 127.0.0.1, the Pi's LAN name, or its
// Tailscale HTTPS address all work alike. The web dev server has no such
// forwarding, so there it calls the page's own host on each server's port.
function serverUrl(path: string, port: number): string {
  if (Platform.OS === 'web') {
    if (!__DEV__) return `${window.location.origin}${path}`;
    return `http://${window.location.hostname}:${port}`;
  }
  return `http://${guessHost() ?? 'localhost'}:${port}`;
}

export function guessDefaultBaseUrl(): string {
  return serverUrl('/ollama', 11434);
}

export function guessDefaultTtsUrl(): string {
  return serverUrl('/tts', 11436);
}

export function guessDefaultKnowledgeUrl(): string {
  return serverUrl('/knowledge', 11435);
}

export function guessDefaultWifiUrl(): string {
  return serverUrl('/wifi', 11437);
}

export async function getModel(): Promise<string> {
  const stored = await AsyncStorage.getItem(MODEL_KEY);
  return stored ?? DEFAULT_MODEL;
}

export async function setModel(model: string): Promise<void> {
  await AsyncStorage.setItem(MODEL_KEY, model.trim());
}

// On by default (Dolly's Voice): each reply is read aloud as soon as it
// finishes streaming, and its speaker button replays or stops it. Without the
// Piper server running (see deploy/pi/README.md) that button just shows a
// warning icon.
export async function getTtsEnabled(): Promise<boolean> {
  const stored = await AsyncStorage.getItem(TTS_ENABLED_KEY);
  return stored === null ? true : stored === 'true';
}

export async function setTtsEnabled(enabled: boolean): Promise<void> {
  await AsyncStorage.setItem(TTS_ENABLED_KEY, String(enabled));
}

// On by default: fails silently in the background if the knowledge server
// isn't running or the base hasn't been imported yet (see
// scripts/import-knowledge.mjs), same as the old chat-history RAG did.
export async function getKnowledgeEnabled(): Promise<boolean> {
  const stored = await AsyncStorage.getItem(KNOWLEDGE_ENABLED_KEY);
  return stored === null ? true : stored === 'true';
}

export async function setKnowledgeEnabled(enabled: boolean): Promise<void> {
  await AsyncStorage.setItem(KNOWLEDGE_ENABLED_KEY, String(enabled));
}

// Volume Control (the header's speaker button): Dolly's voice and Spotify
// each get a 0–10 level plus a mute switch, so muting and unmuting comes back
// to the same level. Applied live, saved on every change.
const SOUND_KEY = 'dollypocket.sound';
export const VOLUME_STEPS = 10;

export interface SoundLevel {
  level: number;
  muted: boolean;
}

export interface SoundSettings {
  voice: SoundLevel;
  music: SoundLevel;
}

export const DEFAULT_SOUND: SoundSettings = {
  voice: { level: VOLUME_STEPS, muted: false },
  music: { level: 8, muted: false },
};

// The 0.0–1.0 gain a player should use for this channel.
export function gain({ level, muted }: SoundLevel): number {
  return muted ? 0 : level / VOLUME_STEPS;
}

export async function getSound(): Promise<SoundSettings> {
  const stored = await AsyncStorage.getItem(SOUND_KEY);
  if (!stored) return DEFAULT_SOUND;
  try {
    return { ...DEFAULT_SOUND, ...JSON.parse(stored) };
  } catch {
    return DEFAULT_SOUND;
  }
}

export async function setSound(sound: SoundSettings): Promise<void> {
  await AsyncStorage.setItem(SOUND_KEY, JSON.stringify(sound));
}
