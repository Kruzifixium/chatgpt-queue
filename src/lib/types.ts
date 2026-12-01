export type ThinkingLevel = string;

export interface ThinkingOption {
  id: ThinkingLevel;
  label: string;
  digit?: string;
  description?: string;
  shortLabel?: string;
  fullLabel?: string;
  mobileFullLabel?: string;
}

export interface Attachment {
  id: string;
  name: string;
  mime: string;
  dataUrl: string;
}

export interface QueueEntry {
  text: string;
  attachments: Attachment[];
  model: string | null;
  thinking: ThinkingLevel | null;
}

export type QueuePhase = "idle" | "sending" | "waiting";

export interface ContextMessage {
  role: "user" | "assistant" | "other";
  text: string;
}

export interface ContextGuardSnapshot {
  estimatedTokens: number;
  messageCount: number;
  soft: boolean;
  critical: boolean;
  messages: ContextMessage[];
}

export interface QueueModelDefinition {
  id: string;
  label: string;
  description?: string;
  shortLabel?: string;
  shorterLabel?: string;
  headerLabel?: string;
  renderHeaderType?: string;
  section?: string;
  group?: string;
  groupLabel?: string;
  order?: number;
  selected?: boolean;
  tiers?: string[];
  subscriptionLevel?: string;
  supportedModels?: string[];
  thinkingEfforts?: ThinkingOption[];
  configurableThinkingEffort?: boolean;
}

export interface QueueModelGroupMeta {
  label: string;
  order: number;
}

export type ShortcutKeyToken =
  | "option"
  | "command"
  | "meta"
  | "shift"
  | "control"
  | "ctrl"
  | "alt"
  | "enter"
  | "return"
  | "delete"
  | "p"
  | "period"
  | "arrowup"
  | "arrowdown"
  | string;

export interface KeyboardShortcutEntry {
  id: string;
  label: string;
  macKeys: ShortcutKeyToken[];
  otherKeys: ShortcutKeyToken[];
}

export interface ShortcutConfig {
  [actionId: string]: {
    macKeys: ShortcutKeyToken[];
    otherKeys: ShortcutKeyToken[];
  };
}

export type ShortcutPreset = "classic" | "thinking-models";
