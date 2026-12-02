import type { ContextGuardSnapshot, ContextMessage } from "./types";
export type { ContextGuardSnapshot, ContextMessage } from "./types";

export interface ContextGuardConfig {
  softTokenBudget: number;
  criticalTokenBudget: number;
  pollMs: number;
  recentMessages: number;
  recentMessageChars: number;
}

export const DEFAULT_CONTEXT_GUARD_CONFIG: ContextGuardConfig = {
  // Keep a deliberately large safety margin below ChatGPT's opaque internal context limit.
  // The estimate is DOM-based, so rotation must happen well before a hard failure.
  softTokenBudget: 40_000,
  criticalTokenBudget: 50_000,
  pollMs: 2_000,
  recentMessages: 4,
  recentMessageChars: 2_500,
};

export const estimateContextTokens = (text: string): number => {
  if (!text) return 0;
  return Math.ceil((text.length / 3.2) * 1.25);
};

export const collectContextMessagesFromDom = (root: ParentNode): ContextMessage[] =>
  Array.from(root.querySelectorAll<HTMLElement>("[data-message-author-role]"))
    .map((node) => {
      const role = node.getAttribute("data-message-author-role");
      const text = (node.innerText || node.textContent || "").trim();
      if (!text) return null;
      return {
        role: role === "user" ? "user" : role === "assistant" ? "assistant" : "other",
        text,
      } as ContextMessage;
    })
    .filter((message): message is ContextMessage => message !== null);

export const snapshotContextBudget = (
  messages: readonly ContextMessage[],
  config: ContextGuardConfig = DEFAULT_CONTEXT_GUARD_CONFIG,
  extraText = "",
): ContextGuardSnapshot => {
  const text = messages.map((message) => message.text).join("\n") + "\n" + extraText;
  const estimatedTokens = estimateContextTokens(text);
  return {
    estimatedTokens,
    messageCount: messages.length,
    soft: estimatedTokens >= config.softTokenBudget,
    critical: estimatedTokens >= config.criticalTokenBudget,
    messages: [...messages],
  };
};

export const trimForHandoff = (text: string, maxChars: number): string => {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxChars) return normalized;
  return "…" + normalized.slice(-(maxChars - 1));
};

export const buildRotationPrompt = ({
  previousUrl,
  snapshot,
  pendingText,
}: {
  previousUrl: string;
  snapshot: ContextGuardSnapshot;
  pendingText?: string;
}): string => {
  const tail = snapshot.messages
    .slice(-DEFAULT_CONTEXT_GUARD_CONFIG.recentMessages)
    .map((message) =>
      "### " + message.role.toUpperCase() + "\n" +
      trimForHandoff(message.text, DEFAULT_CONTEXT_GUARD_CONFIG.recentMessageChars),
    )
    .join("\n\n");

  const pending = pendingText
    ? "\n\n### NEXT USER REQUEST\n" + trimForHandoff(pendingText, 5_000)
    : "";

  return [
    "[CONTEXT ROTATION — AUTOMATIC CONTINUATION]",
    "",
    "This is a fresh ChatGPT conversation created before the previous conversation exhausted its safe context budget.",
    "Continue the same underlying task. Do not ask the user to repeat the old conversation.",
    "",
    "The previous conversation is historical context, not ground truth. The real repository/files, Git history, and durable project state are authoritative. Inspect the actual current state before changing anything.",
    "",
    "Previous chat: " + previousUrl,
    "Conservative context estimate at rotation: " + snapshot.estimatedTokens.toLocaleString("de-DE") +
      " tokens (" + snapshot.messageCount + " visible messages).",
    "",
    "Recent conversation tail:",
    tail || "(no readable tail)",
    pending,
    "",
    "Resume autonomously from the real current state. Preserve existing constraints and decisions where they still match reality. If LOOM/Open Context is unavailable, continue from Git/repository state and do not invent missing information.",
  ].join("\n");
};

export const ROTATION_STORAGE_KEY = "cq:context-guard:rotation-v1";
