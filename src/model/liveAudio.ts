import { invoke } from "@tauri-apps/api/core";

export interface LiveAudioStatus {
  supported: boolean;
  enabled: boolean;
  listening: boolean;
  hearing_audio: boolean;
  permission_needed: boolean;
  captures: string[];
  error?: string | null;
}

export function getLiveAudioStatus(): Promise<LiveAudioStatus> {
  return invoke<LiveAudioStatus>("get_live_audio_status");
}

export function setLiveAudioEnabled(enabled: boolean): Promise<LiveAudioStatus> {
  return invoke<LiveAudioStatus>("set_live_audio_enabled", { enabled });
}

export function openAudioCaptureSettings(): Promise<void> {
  return invoke<void>("open_audio_capture_settings");
}
