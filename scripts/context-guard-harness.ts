import assert from "node:assert";
import { Window } from "happy-dom";
import {
  buildRotationPrompt,
  collectContextMessagesFromDom,
  DEFAULT_CONTEXT_GUARD_CONFIG,
  estimateContextTokens,
  snapshotContextBudget,
  trimForHandoff,
} from "../src/lib/context-guard";

assert.equal(estimateContextTokens(""), 0);
assert.equal(estimateContextTokens("x".repeat(3200)), 1250);

const win = new Window({ url: "https://chatgpt.com/c/test" });
const user = win.document.createElement("div");
user.setAttribute("data-message-author-role", "user");
user.textContent = "Do the real audit.";
const assistant = win.document.createElement("div");
assistant.setAttribute("data-message-author-role", "assistant");
assistant.textContent = "I inspected the repo.";
win.document.body.append(user, assistant);

const messages = collectContextMessagesFromDom(win.document as unknown as ParentNode);
assert.deepEqual(messages, [
  { role: "user", text: "Do the real audit." },
  { role: "assistant", text: "I inspected the repo." },
]);

assert.equal(DEFAULT_CONTEXT_GUARD_CONFIG.softTokenBudget, 40_000);
assert.equal(DEFAULT_CONTEXT_GUARD_CONFIG.criticalTokenBudget, 50_000);

const below = snapshotContextBudget([{ role: "user", text: "x".repeat(1000) }]);
assert.equal(below.soft, false);
assert.equal(below.critical, false);

const softOnly = snapshotContextBudget([{ role: "user", text: "x".repeat(102400) }]);
assert.equal(softOnly.soft, true);
assert.equal(softOnly.critical, false);

const above = snapshotContextBudget([{ role: "user", text: "x".repeat(130000) }]);
assert.equal(above.soft, true);
assert.equal(above.critical, true);

assert.equal(trimForHandoff("  a   b  ", 20), "a b");
assert.equal(trimForHandoff("abcdefghij", 5), "…ghij");

const prompt = buildRotationPrompt({
  previousUrl: "https://chatgpt.com/c/abc",
  snapshot: {
    estimatedTokens: 81234,
    messageCount: 18,
    soft: true,
    critical: true,
    messages,
  },
  pendingText: "Continue the actual work.",
});

assert(prompt.includes("[CONTEXT ROTATION — AUTOMATIC CONTINUATION]"));
assert(prompt.includes("https://chatgpt.com/c/abc"));
assert(prompt.includes("81.234"));
assert(prompt.includes("NEXT USER REQUEST"));
assert(prompt.includes("Continue the actual work."));
assert(prompt.includes("Git history"));
assert(DEFAULT_CONTEXT_GUARD_CONFIG.criticalTokenBudget > DEFAULT_CONTEXT_GUARD_CONFIG.softTokenBudget);

console.log("context guard harness passed");
