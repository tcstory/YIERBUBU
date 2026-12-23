import type { SavedAccessoryState } from './accessories';
import type { Character } from './bearScene';
import type { CharacterRef, PackSummary } from './characters/types';
import type { VectorPackData } from './characters/vector/schema';
import type { KeyboardLayout } from './keyboard';

interface PetWindow {
  listen<T>(event: string, callback: (event: { payload: T }) => void): Promise<() => void>;
}

export type UpdateMode = 'manual' | 'auto';

export interface RestReminderPreferences {
  enabled: boolean;
  minutes: number;
  condition: 'noFishing' | 'interval';
  breakMinutes?: number;
  postponeMinutes?: number;
  idleResetMinutes?: number;
  centerOnRest?: boolean;
  restScale?: number;
  soundEnabled?: boolean;
  workHoursEnabled?: boolean;
  workStartMinutes?: number;
  workEndMinutes?: number;
}

export const defaultRestReminder: Readonly<Required<RestReminderPreferences>> = {
  enabled: false,
  minutes: 30,
  condition: 'noFishing',
  breakMinutes: 5,
  postponeMinutes: 3,
  idleResetMinutes: 5,
  centerOnRest: true,
  restScale: 160,
  soundEnabled: true,
  workHoursEnabled: false,
  workStartMinutes: 9 * 60,
  workEndMinutes: 19 * 60,
};

export interface PetPreferences {
  character: Character;
  scale: number;
  opacity: number;
  alwaysOnTop: boolean;
  keyProjection: boolean;
  powerSaving?: boolean;
  headphones?: boolean;
  accessories?: Readonly<Record<string, SavedAccessoryState>>;
  devicesFacePet: boolean;
  keyboardLayout: KeyboardLayout;
  updateMode: UpdateMode;
  restReminder: RestReminderPreferences;
}

export interface AccessoryPreferenceChange {
  accessoryId: string;
  enabled: boolean;
  model?: string;
  variant?: string;
}

// The backend updates a single accessory at a time, including legacy headphones.
type EditablePreference = Exclude<keyof PetPreferences, 'headphones' | 'accessories'>;

export type PreferenceChange =
  | {
      [Name in EditablePreference]: { kind: Name; value: Required<PetPreferences>[Name] };
    }[EditablePreference]
  | { kind: 'accessory'; value: AccessoryPreferenceChange }
  | { kind: 'overFullscreen'; value: boolean };

export interface AutostartState {
  enabled: boolean;
  gameMode?: boolean;
}

export interface PassThroughCursor {
  x: number;
  y: number;
}

export type CharacterSelection = CharacterRef;

export interface CharacterSelectionSnapshot {
  requestSeq?: number;
  selection: CharacterSelection;
  version: number;
}

export interface CharacterActivationRequest {
  selection: CharacterSelection;
  requestSeq: number;
}

export interface CharacterActivationResponse {
  status: 'requested' | 'deferred';
  selection: CharacterSelection;
  requestSeq: number;
}

export interface PackValidationIssue {
  code: string;
  field: string;
  message: string;
}

export interface PackError {
  code: string;
  field: string;
  message: string;
  issues?: PackValidationIssue[];
}

export interface ValidatedPackPayload extends VectorPackData {
  summary: PackSummary;
  license?: string;
}

export interface PetSettings {
  appVersion: string;
  sceneTop?: number;
  musicAvailable?: boolean;
  preferences: PetPreferences;
  characterSelection?: CharacterSelection;
  selectionVersion?: number;
  selectionFallbackReason?: string;
  inputEnabled: boolean;
  autostart: boolean;
  autostartGameMode?: boolean;
  passThroughCursor?: PassThroughCursor | null;
  gameMode?: boolean;
  macosInput?: MacosInputStatus;
  lowPowerMode?: boolean;
  overFullscreen?: boolean;
  linuxInput?: LinuxInputStatus;
  linuxNativeFrames?: boolean;
  linuxWaylandWindow?: boolean;
}

export type ManualCheckResult =
  | { status: 'upToDate' }
  | { status: 'available'; version: string }
  | { status: 'failed'; message: string };

export type UpdatePhase = 'available' | 'downloading' | 'installing' | 'error';

export interface UpdatePromptState {
  currentVersion: string;
  version: string;
  notes: string;
  allowIgnoreVersion: boolean;
  phase: UpdatePhase;
  downloaded: number;
  total: number | null;
  error: string | null;
}

export type MacosInputStatus = 'running' | 'paused' | 'needsPermission' | 'unavailable' | 'unsupported';
export type LinuxInputStatus = 'running' | 'waylandEvdev' | 'wayland' | 'unavailable';

declare global {
  interface Window {
    __TAURI__?: {
      window: { getCurrentWindow(): PetWindow };
      core: { invoke<T>(command: string, args?: Record<string, unknown> | ArrayBuffer): Promise<T> };
    };
  }
}

export const tauri = window.__TAURI__;

export function formatVersion(version: string): string {
  const trimmed = version.trim();
  return trimmed.startsWith('v') || trimmed.startsWith('V') ? trimmed : `v${trimmed}`;
}
