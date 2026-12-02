import assert from "node:assert";
import { Window } from "happy-dom";
import { composer, findEditor, findSendButton, isGenerating } from "../src/runtime/dom-adapters";

const env = new Window({ url: "https://chatgpt.com/" });
const doc = env.document;
globalThis.window = env as unknown as typeof window;
globalThis.document = doc as unknown as Document;
globalThis.HTMLElement = env.HTMLElement as unknown as typeof HTMLElement;
globalThis.HTMLButtonElement = env.HTMLButtonElement as unknown as typeof HTMLButtonElement;

doc.body.innerHTML = `
<form data-chatgpt-composer>
  <div data-composer-markdown contenteditable="true" role="textbox" aria-label="Chat with ChatGPT"></div>
  <button type="button" aria-label="Send message"></button>
</form>
`;

assert(findEditor(), "current ChatGPT composer editor should be found");
assert(composer(), "current ChatGPT composer root should be found");
assert(findSendButton(composer()), "current ChatGPT send button should be found");
assert(!isGenerating(), "idle composer should not be generating");

const stop = doc.createElement("button");
stop.type = "button";
stop.setAttribute("aria-label", "Stop generating");
composer()?.appendChild(stop as unknown as Node);
assert(isGenerating(), "current ChatGPT stop button should mark generation as active");

console.log("dom adapters harness passed");
