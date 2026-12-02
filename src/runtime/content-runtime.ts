import { createQueueHelpers } from "../lib/queue";
import { createInitialState } from "../lib/state";
import { createQueueStateEmitter, type QueueStateChangeReason } from "../lib/state/events";
import { LEGACY_STORAGE_KEY, resolveConversationIdentifier, hostToken } from "../lib/storage";
import {
    createStorageManager,
    type PersistedQueueState,
} from "../lib/storage-manager";
	import type {
	    QueueEntry,
	    QueueModelDefinition,
	    ShortcutPreset,
	    ThinkingLevel,
	    ThinkingOption,
	} from "../lib/types";
import { composer, findEditor, isGenerating } from "./dom-adapters";
import {
  buildRotationPrompt,
  collectContextMessagesFromDom,
  DEFAULT_CONTEXT_GUARD_CONFIG,
  ROTATION_STORAGE_KEY,
  snapshotContextBudget,
  type ContextGuardSnapshot,
} from "../lib/context-guard";
import { initComposerController, type ComposerController } from "./composer-controller";
import { initModelController, type ModelController } from "./model-controller";
import { initQueueController, type QueueController } from "./queue-controller";
import { initShortcuts } from "./shortcuts";
import { createSettingsModal, type SettingsModalElements } from "../lib/ui/settings";
import type { Context, PlatformFlags } from "./types";

type ShortcutHandles = ReturnType<typeof initShortcuts> | null;

const MODEL_SHORTCUT_KEY_ORDER = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "0"];

const normalizeThinkingOptionId = (value: unknown): ThinkingLevel | null => {
    if (typeof value !== "string") return null;

    const normalized = value.trim().toLowerCase();

    if (!normalized) return null;

    return normalized as ThinkingLevel;
};

const dispatchPointerAndMousePress = (target: Element | null) => {
    if (!(target instanceof HTMLElement)) return false;

    const rect = target.getBoundingClientRect();
    const clientX = rect.left + rect.width / 2;
    const clientY = rect.top + rect.height / 2;
    const screenX = (window.screenX || 0) + clientX;
    const screenY = (window.screenY || 0) + clientY;
    const pageX = clientX + (window.scrollX || window.pageXOffset || 0);
    const pageY = clientY + (window.scrollY || window.pageYOffset || 0);
    const pointerInit = {
        bubbles: true,
        cancelable: true,
        pointerId: 1,
        pointerType: "mouse",
        isPrimary: true,
        button: 0,
        buttons: 1,
        clientX,
        clientY,
        screenX,
        screenY,
        pageX,
        pageY,
    } as const;

    try {
        if (typeof PointerEvent === "function") {
            target.dispatchEvent(
                new PointerEvent("pointerdown", {
                    ...pointerInit,
                }),
            );
            target.dispatchEvent(
                new PointerEvent("pointerup", {
                    ...pointerInit,
                }),
            );
        }
    } catch (_) {
        /* PointerEvent may be unavailable */
    }

    const mouseDown = new MouseEvent("mousedown", {
        bubbles: true,
        cancelable: true,
        button: 0,
        buttons: 1,
        clientX,
        clientY,
        screenX,
        screenY,
    });

    const mouseUp = new MouseEvent("mouseup", {
        bubbles: true,
        cancelable: true,
        button: 0,
        buttons: 0,
        clientX,
        clientY,
        screenX,
        screenY,
    });

    const mouseClick = new MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        button: 0,
        clientX,
        clientY,
        screenX,
        screenY,
    });

    target.dispatchEvent(mouseDown);
    target.dispatchEvent(mouseUp);
    target.dispatchEvent(mouseClick);

    return true;
};

const dispatchKeyboardEnterPress = (target: Element | null) => {
    if (!(target instanceof HTMLElement)) return false;

    const keyOpts = {
        bubbles: true,
        cancelable: true,
        key: "Enter",
        code: "Enter",
        keyCode: 13,
        which: 13,
    } as const;

    target.dispatchEvent(new KeyboardEvent("keydown", keyOpts));
    target.dispatchEvent(new KeyboardEvent("keyup", keyOpts));

    return true;
};

const resolvePlatformFlags = (): PlatformFlags => {
    const navPlatform =
        typeof navigator === "object"
            ? ((navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform ||
                navigator.platform ||
                navigator.userAgent ||
                "")
            : "";

    const isApplePlatform = /mac|iphone|ipad|ipod/i.test(navPlatform);
    const pauseShortcutLabel = isApplePlatform ? "Command+Shift+P" : "Ctrl+Shift+P";

    return {
        isApplePlatform,
        navPlatform,
        pauseShortcutLabel,
        modelShortcutKeyOrder: MODEL_SHORTCUT_KEY_ORDER,
    };
};

const createContentContext = (): Context => {
    const state = createInitialState();
    const events = createQueueStateEmitter(state);

    const emitStateChange = (
        reason: QueueStateChangeReason = "state:change",
        detail?: Record<string, unknown>,
    ) => {
        events.emit(reason, detail);
    };

    const storageManager = createStorageManager<PersistedQueueState>({
        legacyKey: LEGACY_STORAGE_KEY,
        onError: (type, error) => {
            console.error(`cq: failed to ${type} persisted state`, error);
        },
    });

    const queueHelpers = createQueueHelpers(normalizeThinkingOptionId);

    return {
        state,
        events,
        emitStateChange,
        storageManager,
        queueHelpers,
        platform: resolvePlatformFlags(),
        dispatchers: {
            dispatchPointerAndMousePress,
            dispatchKeyboardEnterPress,
        },
        ui: {
            composerRoot: composer,
        },
        logger: console,
    };
};

class ContentRuntime {
    private readonly ctx: Context;

    private modelController: ModelController | null = null;

    private composerController: ComposerController | null = null;

    private queueController: QueueController | null = null;

    private shortcuts: ShortcutHandles = null;

    private shortcutPresetInUse: ShortcutPreset = "classic";

    private settingsModal: SettingsModalElements | null = null;

    private saveTimer: ReturnType<typeof setTimeout> | null = null;

    private hydrated = false;

    private activeConversationIdentifier = resolveConversationIdentifier();

    private rootObserver: MutationObserver | null = null;

    private conversationChangeInterval = 0;

    private contextGuardInterval = 0;

    private contextGuardRoot: HTMLElement | null = null;

    private contextGuardSnapshot: ContextGuardSnapshot | null = null;

    private contextRotationInFlight = false;

    private bridgeInjected = false;

    constructor(ctx: Context) {
        this.ctx = ctx;
    }

    start() {
        this.injectBridgeScript();
        this.initControllers();
        this.attachEventSubscriptions();
        this.initShortcuts();
        this.attachGlobalObservers();
        this.bootstrapUI();
        this.initContextGuard();
        this.loadInitialState();
        this.exposeDebugHooks();
    }

    private persistable = (): PersistedQueueState => ({
        running: this.ctx.state.running,
        queue: this.ctx.state.queue.map((entry: QueueEntry) => this.ctx.queueHelpers.cloneEntry(entry)),
        collapsed: this.ctx.state.collapsed,
        paused: this.ctx.state.paused,
        pauseReason: this.ctx.state.pauseReason,
        pausedAt: this.ctx.state.pausedAt,
        shortcuts: this.ctx.state.shortcuts,
        shortcutPreset: this.ctx.state.shortcutPreset,
    });

    private saveState = (
        identifier: string | null | undefined = this.activeConversationIdentifier,
    ) => {
        this.ctx.storageManager.saveSnapshot(identifier, this.persistable());
    };

    private scheduleSaveState = () => {
        if (this.saveTimer) clearTimeout(this.saveTimer);

        this.saveTimer = setTimeout(() => {
            this.saveTimer = null;
            this.saveState();
        }, 150);
    };

    private injectBridgeScript = () => {
        if (this.bridgeInjected) return;

        const existing = document.getElementById("cq-bridge-script");

        if (existing) {
            this.bridgeInjected = true;
            return;
        }

        const url = chrome.runtime?.getURL?.("bridge.js") || "";

        if (!url) return;

        try {
            const script = document.createElement("script");
            script.id = "cq-bridge-script";
            script.src = url;
            script.type = "module";
            script.async = false;
            script.onload = () => {
                this.bridgeInjected = true;
            };
            script.onerror = () => {
                console.warn("[cq] failed to load bridge.js");
            };
            document.documentElement?.appendChild(script);
        } catch (_) {
            /* noop */
        }
    };

    private initControllers() {
        this.modelController = initModelController({
            state: this.ctx.state,
            emitStateChange: this.ctx.emitStateChange,
            refreshControls: () => this.queueController?.refreshControls(),
            saveState: this.saveState,
            dispatchPointerAndMousePress: this.ctx.dispatchers.dispatchPointerAndMousePress,
            dispatchKeyboardEnterPress: this.ctx.dispatchers.dispatchKeyboardEnterPress,
        });

        this.queueController = initQueueController({
            state: this.ctx.state,
            emitStateChange: this.ctx.emitStateChange,
            saveState: this.saveState,
            scheduleSaveState: this.scheduleSaveState,
            modelController: this.modelController,
            getComposerController: () => this.composerController,
            pauseShortcutLabel: this.ctx.platform.pauseShortcutLabel,
        });

	        this.composerController = initComposerController({
	            state: this.ctx.state,
	            emitStateChange: this.ctx.emitStateChange,
	            saveState: this.saveState,
	            refreshControls: () => this.queueController?.refreshControls(),
            scheduleControlRefresh: () => this.queueController?.scheduleControlRefresh(),
            setPaused: this.queueController.setPaused,
            labelForModel: this.modelController.labelForModel,
            supportsThinkingForModel: this.modelController.supportsThinkingForModel,
            getCurrentModelId: this.modelController.getCurrentModelId,
            getCurrentModelLabel: this.modelController.getCurrentModelLabel,
            ensureModel: this.modelController.ensureModel,
            markModelSelected: this.modelController.markModelSelected,
            openModelDropdownForAnchor: this.modelController.openModelDropdownForAnchor,
            modelMenuController: this.modelController.modelMenuController,
            activateMenuItem: this.modelController.activateMenuItem,
            dispatchPointerAndMousePress: this.ctx.dispatchers.dispatchPointerAndMousePress,
            queueList: this.queueController.list,
            applyModelSelectionToEntry: this.queueController.applyModelSelectionToEntry,
	            setEntryThinkingOption: this.queueController.setEntryThinkingOption,
	            resolveQueueEntryThinkingLabel: this.queueController.resolveQueueEntryThinkingLabel,
	            addAttachmentsToEntry: this.queueController.addAttachmentsToEntry,
	        });

        this.queueController.attachComposerController(this.composerController);
    }

    private attachEventSubscriptions() {
        this.ctx.events.subscribe((_state, event) => {
            if (event.reason === "plan:detected") {
                this.shortcuts?.dispose();
                this.initShortcuts();
            }

            this.queueController?.refreshAll();
        });
    }

    private initShortcuts() {
        if (!this.modelController) return;

        const selectThinkingTimeOption = async (optionId: ThinkingLevel) =>
            this.composerController?.selectThinkingTimeOption(optionId) ?? false;

        const queueComposerInput = async () =>
            this.composerController?.queueComposerInput() ?? false;

	        const queueFromComposer = async ({ hold = false } = {}) =>
	            this.composerController?.queueFromComposer({ hold }) ?? false;

	        const detectedPlan = this.modelController.detectUserPlan();

	        const normalizeModelId = (value: string | null | undefined) =>
	            String(value || "").trim().toLowerCase();

	        const resolveThinkingShortcutOptions = (): ThinkingOption[] => {
	            const models = this.ctx.state.models || [];
	            const currentModelId = this.modelController?.getCurrentModelId() || "";
	            const normalizedCurrent = normalizeModelId(currentModelId);

	            if (!normalizedCurrent) return [];

	            const currentModel = models.find(
	                (model) => normalizeModelId(model.id) === normalizedCurrent,
	            );

	            const options = currentModel?.thinkingEfforts || [];

	            if (!options.length) return [];

	            return options.map((option, index) => ({
	                ...option,
	                digit: String(index + 1),
	            }));
	        };

	        const thinkingShortcutOptions = resolveThinkingShortcutOptions();

	        this.shortcuts = initShortcuts({
	            state: this.ctx.state,
	            isApplePlatform: this.ctx.platform.isApplePlatform,
	            modelShortcutOrder: this.ctx.platform.modelShortcutKeyOrder,
            thinkingOptions: thinkingShortcutOptions,
            shortcutPreset: this.ctx.state.shortcutPreset,
            userPlan: detectedPlan,
            getCurrentModelId: this.modelController.getCurrentModelId,
            getCurrentThinkingOption: () =>
                this.composerController?.getCurrentThinkingOption() ?? null,
            getQueueRows: () => this.queueController?.getQueueRows() ?? [],
            focusQueueRow: (row) => this.queueController?.focusQueueRow(row) ?? false,
            focusComposerEditor: () => this.queueController?.focusComposerEditor() ?? false,
            getComposerNode: this.ctx.ui.composerRoot,
            togglePaused: () => this.queueController?.togglePaused(),
            setCollapsed: (collapsed) => this.queueController?.setCollapsed(collapsed),
            openModelSwitcherDropdown: this.modelController.openModelSwitcherDropdown,
            dedupeModelsForDisplay: this.modelController.dedupeModelsForDisplay,
            resolveModelOrder: this.modelController.resolveModelOrder,
            handleComposerModelSelection: async (model: QueueModelDefinition | null) =>
                this.composerController?.handleComposerModelSelection(model) ?? false,
            selectThinkingTimeOption,
            emitStateChange: this.ctx.emitStateChange,
            scheduleControlRefresh: () => this.queueController?.scheduleControlRefresh(),
            queueFromComposer,
            queueComposerInput,
            openSettings: () => this.openSettings(),
        });

        this.shortcutPresetInUse = this.ctx.state.shortcutPreset;
    }

    private setShortcutPreset = (preset: ShortcutPreset) => {
        const nextPreset: ShortcutPreset =
            preset === "thinking-models" ? "thinking-models" : "classic";

        if (this.ctx.state.shortcutPreset === nextPreset) return;

        this.ctx.state.shortcutPreset = nextPreset;

        this.shortcuts?.dispose();
        this.initShortcuts();
        this.scheduleSaveState();
        this.shortcuts?.refreshPopoverBurst();
    };

    private openSettings = () => {
        if (this.settingsModal) {
            this.settingsModal.root.remove();
            this.settingsModal = null;
        }

        if (!this.shortcuts) return;
        const modal = createSettingsModal({
            getState: () => this.ctx.state,
            isApplePlatform: this.ctx.platform.isApplePlatform,
            shortcutPreset: this.ctx.state.shortcutPreset,
            getAllShortcuts: () => this.shortcuts?.getAllShortcutEntries() ?? [],
            onSave: (shortcuts) => {
                this.ctx.state.shortcuts = shortcuts;
                this.scheduleSaveState();
                this.shortcuts?.refreshPopover();
            },
            onPresetChange: (preset) => {
                this.setShortcutPreset(preset);
            },
        });

        document.body.appendChild(modal.root);
        this.settingsModal = modal;
    }

    private attachGlobalObservers() {
        chrome.runtime?.onMessage.addListener((msg, _sender, sendResponse) => {
            if (msg?.type === "queue-from-shortcut") void this.composerController?.queueComposerInput();

            if (msg?.type === "toggle-ui") {
                // Legacy support for older popup
                this.queueController?.setCollapsed(false);
            }

            if (msg?.type === "toggle-queue") {
                this.queueController?.togglePaused();
            }

            if (msg?.type === "show-ui") {
                this.queueController?.setCollapsed(false);
            }

            if (msg?.type === "open-settings") {
                this.openSettings();
            }

            if (msg?.type === "get-status") {
                sendResponse({
                    paused: this.ctx.state.paused,
                    collapsed: this.ctx.state.collapsed
                });
            }
        });

        this.conversationChangeInterval = window.setInterval(
            () => this.handleConversationChangeIfNeeded(),
            800,
        );

        window.addEventListener("popstate", () => this.handleConversationChangeIfNeeded());
        window.addEventListener("hashchange", () => this.handleConversationChangeIfNeeded());

        if (typeof history === "object" && history) {
            const notifyConversationChange = () => this.handleConversationChangeIfNeeded();

            (["pushState" as const, "replaceState" as const] as const).forEach((method) => {
                const original = history[method];

                if (typeof original !== "function") return;

                history[method] = function cqPatchedHistoryMethod(
                    this: History,
                    ...args: Parameters<History[typeof method]>
                ) {
                    const result = original.apply(this, args);

                    notifyConversationChange();

                    return result;
                } as History[typeof method];
            });
        }

        window.addEventListener("beforeunload", () => {
            this.teardown();
        });

        this.rootObserver = new MutationObserver(() => {
            this.queueController?.scheduleControlRefresh();
            this.queueController?.ensureMounted();
            this.shortcuts?.refreshPopover();
            this.handleConversationChangeIfNeeded();
        });

        this.rootObserver.observe(document.documentElement, {
            subtree: true,
            childList: true,
        });
    }

    private readRotationState = (): { prompt: string; createdAt: number } | null => {
        try {
            const raw = localStorage.getItem(ROTATION_STORAGE_KEY);
            if (!raw) return null;
            const parsed = JSON.parse(raw) as Record<string, unknown>;
            return typeof parsed.prompt === "string"
                ? {
                    prompt: parsed.prompt,
                    createdAt: typeof parsed.createdAt === "number" ? parsed.createdAt : 0,
                }
                : null;
        } catch (_) {
            return null;
        }
    };

    private writeRotationState = (prompt: string) => {
        try {
            localStorage.setItem(
                ROTATION_STORAGE_KEY,
                JSON.stringify({ prompt, createdAt: Date.now() }),
            );
            return true;
        } catch (_) {
            return false;
        }
    };

    private fillRotationComposer = (text: string): boolean => {
        const editor = findEditor();
        if (!editor) return false;

        editor.focus();
        const selection = getSelection();
        const range = document.createRange();
        range.selectNodeContents(editor);
        selection?.removeAllRanges();
        selection?.addRange(range);

        let inserted = false;
        try {
            inserted = document.execCommand("insertText", false, text);
        } catch (_) {
            /* fallback below */
        }

        if (!inserted || (editor.innerText || editor.textContent || "").trim() !== text.trim()) {
            editor.replaceChildren(document.createTextNode(text));
            editor.dispatchEvent(
                new InputEvent("input", {
                    bubbles: true,
                    inputType: "insertText",
                    data: text,
                }),
            );
        }

        editor.dispatchEvent(new Event("change", { bubbles: true }));
        return (editor.innerText || editor.textContent || "").trim() === text.trim();
    };

    private renderContextGuard = (snapshot: ContextGuardSnapshot | null, status?: string) => {
        if (!snapshot?.soft) {
            this.contextGuardRoot?.remove();
            this.contextGuardRoot = null;
            return;
        }

        if (!this.contextGuardRoot) {
            const root = document.createElement("div");
            root.id = "cq-context-guard";
            root.style.cssText =
                "position:fixed;top:12px;left:50%;transform:translateX(-50%);z-index:2147483646;background:#171717;color:#eee;border:1px solid #555;border-radius:12px;padding:10px 12px;display:flex;align-items:center;gap:10px;font:13px system-ui,sans-serif;box-shadow:0 8px 30px #0008;max-width:min(760px,calc(100vw - 24px));";
            document.body.appendChild(root);
            this.contextGuardRoot = root;
        }

        this.contextGuardRoot.replaceChildren();

        const label = document.createElement("span");
        label.textContent =
            (snapshot.critical ? "Kontext fast voll" : "Kontext wird knapp") +
            " · ~" +
            snapshot.estimatedTokens.toLocaleString("de-DE") +
            " Tokens";
        this.contextGuardRoot.appendChild(label);

        if (status) {
            const statusNode = document.createElement("span");
            statusNode.style.opacity = "0.75";
            statusNode.textContent = status;
            this.contextGuardRoot.appendChild(statusNode);
            return;
        }

        const button = document.createElement("button");
        button.textContent = "Jetzt rotieren";
        button.style.cssText =
            "border:0;border-radius:8px;padding:6px 9px;background:#10a37f;color:#fff;cursor:pointer;font:inherit;white-space:nowrap;";
        button.addEventListener("click", () => void this.rotateContext("manual"));
        this.contextGuardRoot.appendChild(button);
    };

    private collectContext = () => collectContextMessagesFromDom(document);

    private rotateContext = (reason: "automatic" | "manual" | "pre-send", pendingText = "") => {
        if (this.contextRotationInFlight) return;
        if (!location.pathname.match(/^\/c\//)) return;

        if (isGenerating()) {
            if (this.contextGuardSnapshot) {
                this.renderContextGuard(
                    this.contextGuardSnapshot,
                    "Warte auf das Ende der aktuellen Antwort …",
                );
            }
            return;
        }

        if (this.composerController?.composerHasAttachments()) {
            if (this.contextGuardSnapshot) {
                this.renderContextGuard(
                    this.contextGuardSnapshot,
                    "Dateianhang im Composer — Rotation pausiert, damit nichts verloren geht.",
                );
            }
            return;
        }

        const messages = this.collectContext();
        const snapshot =
            this.contextGuardSnapshot ??
            snapshotContextBudget(messages, DEFAULT_CONTEXT_GUARD_CONFIG, pendingText);

        const prompt = buildRotationPrompt({
            previousUrl: location.href,
            snapshot,
            pendingText,
        });

        if (!this.writeRotationState(prompt)) {
            this.renderContextGuard(snapshot, "Rotation konnte nicht persistiert werden.");
            return;
        }

        this.contextRotationInFlight = true;
        console.info("[cq][context-guard] rotating conversation", {
            reason,
            estimatedTokens: snapshot.estimatedTokens,
            messageCount: snapshot.messageCount,
        });
        location.assign("https://chatgpt.com/");
    };

    private processPendingRotation = async () => {
        const pending = this.readRotationState();
        if (!pending) return;
        if (location.pathname !== "/") return;
        if (!this.composerController || this.contextRotationInFlight) return;

        this.contextRotationInFlight = true;

        try {
            await new Promise((resolve) => setTimeout(resolve, 900));

            if (!this.fillRotationComposer(pending.prompt)) {
                throw new Error("new-chat composer was not ready");
            }

            if (!(await this.composerController.waitForSendReady(8_000))) {
                throw new Error("new-chat send button was not ready");
            }

            this.composerController.clickSend();
            const launched = await this.composerController.waitForSendLaunch(8_000);
            if (!launched) {
                throw new Error("new-chat continuation send was not confirmed");
            }

            // The send has crossed the backend launch boundary. Consume the baton now,
            // otherwise the root-page refresh loop can replay the same continuation
            // before ChatGPT finishes the SPA navigation into the new conversation.
            localStorage.removeItem(ROTATION_STORAGE_KEY);
            console.info("[cq][context-guard] resumed in fresh conversation");
        } catch (error) {
            try {
                localStorage.setItem(
                    ROTATION_STORAGE_KEY,
                    JSON.stringify({ ...pending, createdAt: Date.now() }),
                );
            } catch (_) {
                /* do not mask the original failure */
            }
            console.error("[cq][context-guard] resume failed", error);
        } finally {
            this.contextRotationInFlight = false;
        }
    };

    private refreshContextGuard = () => {
        if (location.pathname === "/") {
            void this.processPendingRotation();
            return;
        }

        if (!location.pathname.match(/^\/c\//)) return;

        const messages = this.collectContext();
        if (!messages.length) return;

        const snapshot = snapshotContextBudget(messages, DEFAULT_CONTEXT_GUARD_CONFIG);
        this.contextGuardSnapshot = snapshot;

        if (!snapshot.soft) {
            this.renderContextGuard(null);
            return;
        }

        this.renderContextGuard(snapshot);
        if (snapshot.critical) {
            this.rotateContext("automatic");
        }
    };

    private installContextPreSendGuard = () => {
        const capture = (event: Event) => {
            if (!location.pathname.match(/^\/c\//)) return;
            if (this.contextRotationInFlight) return;

            const target = event.target instanceof Element
                ? event.target.closest("button,[role='button']")
                : null;
            const label = target?.getAttribute("aria-label") || target?.textContent || "";

            if (target && !/(send|senden|send message|send prompt)/i.test(label) &&
                !target.matches("[data-testid*='send' i],#composer-submit-button")) {
                return;
            }

            const pendingText = this.composerController?.getComposerPromptText() ?? "";
            const snapshot = snapshotContextBudget(
                this.collectContext(),
                DEFAULT_CONTEXT_GUARD_CONFIG,
                pendingText,
            );

            if (!snapshot.critical) return;

            event.preventDefault();
            event.stopImmediatePropagation();
            this.contextGuardSnapshot = snapshot;
            this.rotateContext("pre-send", pendingText);
        };

        document.addEventListener("click", capture, true);

        const keydown = (event: KeyboardEvent) => {
            if (!location.pathname.match(/^\/c\//)) return;
            if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;

            const editor = findEditor();
            if (!editor || event.target !== editor) return;

            const pendingText = this.composerController?.getComposerPromptText() ?? "";
            const snapshot = snapshotContextBudget(
                this.collectContext(),
                DEFAULT_CONTEXT_GUARD_CONFIG,
                pendingText,
            );

            if (!snapshot.critical) return;

            event.preventDefault();
            event.stopImmediatePropagation();
            this.contextGuardSnapshot = snapshot;
            this.rotateContext("pre-send", pendingText);
        };

        document.addEventListener("keydown", keydown, true);

        this.contextGuardCleanup = () => {
            document.removeEventListener("click", capture, true);
            document.removeEventListener("keydown", keydown, true);
        };
    };

    private contextGuardCleanup: (() => void) | null = null;

    private initContextGuard = () => {
        this.installContextPreSendGuard();
        if (this.contextGuardInterval) clearInterval(this.contextGuardInterval);
        this.contextGuardInterval = window.setInterval(
            this.refreshContextGuard,
            DEFAULT_CONTEXT_GUARD_CONFIG.pollMs,
        );
        this.refreshContextGuard();
    };

    private disposeContextGuard = () => {
        if (this.contextGuardInterval) clearInterval(this.contextGuardInterval);
        this.contextGuardInterval = 0;
        this.contextGuardCleanup?.();
        this.contextGuardCleanup = null;
        this.contextGuardRoot?.remove();
        this.contextGuardRoot = null;
        this.contextGuardSnapshot = null;
        this.contextRotationInFlight = false;
    };

    private bootstrapUI() {
        this.queueController?.ensureMounted();
        this.shortcuts?.refreshPopover();
        this.queueController?.refreshVisibility();
    }

    private applyPersistedState = (snapshot: PersistedQueueState | null) => {
        const cq = snapshot && typeof snapshot === "object" ? snapshot : null;
        this.ctx.state.running = false;
        this.ctx.state.queue = Array.isArray(cq?.queue)
            ? cq.queue.map((item) => this.ctx.queueHelpers.normalizeEntry(item))
            : [];
        this.ctx.state.collapsed = typeof cq?.collapsed === "boolean" ? cq.collapsed : false;
        this.ctx.state.paused = typeof cq?.paused === "boolean" ? cq.paused : false;
        this.ctx.state.pauseReason = typeof cq?.pauseReason === "string" ? cq.pauseReason : "";
        this.ctx.state.pausedAt = typeof cq?.pausedAt === "number" ? cq.pausedAt : null;
        this.ctx.state.shortcuts = cq?.shortcuts && typeof cq.shortcuts === "object" ? cq.shortcuts : {};
        this.ctx.state.shortcutPreset = cq?.shortcutPreset === "thinking-models" ? "thinking-models" : "classic";

        if (this.shortcuts && this.ctx.state.shortcutPreset !== this.shortcutPresetInUse) {
            this.shortcuts.dispose();
            this.initShortcuts();
        }

        this.ctx.emitStateChange("state:hydrate");
        this.hydrated = true;
        this.queueController?.setHydrated(true);
        this.queueController?.refreshVisibility();
    };

    private loadPersistedState = (identifier = this.activeConversationIdentifier) =>
        this.ctx.storageManager.loadSnapshot(identifier).then((snapshot: PersistedQueueState | null) => {
            this.applyPersistedState(snapshot);
            return snapshot;
        });

    private persistActiveConversationState = () => {
        if (!this.hydrated) return;

        if (this.saveTimer) {
            clearTimeout(this.saveTimer);
            this.saveTimer = null;
        }

        this.saveState(this.activeConversationIdentifier);
    };

    private handleConversationChangeIfNeeded = () => {
        const nextIdentifier = resolveConversationIdentifier();

        if (nextIdentifier === this.activeConversationIdentifier) return;

        const host = hostToken();
        const isRootPath = (id: string | null | undefined) =>
            typeof id === "string" && id.startsWith(`${host}::path::%2F`);
        const isChatPath = (id: string | null | undefined) =>
            typeof id === "string" && id.startsWith(`${host}::chat::`);

        const upgradingToFirstConversation =
            isRootPath(this.activeConversationIdentifier) &&
            isChatPath(nextIdentifier) &&
            this.ctx.state.queue.length > 0;

        if (upgradingToFirstConversation) {
            this.activeConversationIdentifier = nextIdentifier;
            this.saveState(nextIdentifier);
            return;
        }

        this.persistActiveConversationState();
        this.activeConversationIdentifier = nextIdentifier;
        this.queueController?.resetStateForNewConversation();
        this.hydrated = false;
        this.loadPersistedState(nextIdentifier)
            .then(() => this.modelController?.ensureModelOptions())
            .catch(() => {});
    };

    private loadInitialState() {
        this.loadPersistedState()
            .then(() => this.modelController?.ensureModelOptions())
            .catch(() => {})
            .finally(() => {
                this.modelController?.scheduleHeaderModelSync(0);
            });
    }

    private teardown() {
        this.disposeContextGuard();
        if (this.conversationChangeInterval) {
            clearInterval(this.conversationChangeInterval);
        }

        this.persistActiveConversationState();
        this.modelController?.dispose?.();
        this.composerController?.dispose?.();
        this.queueController?.dispose?.();
        this.shortcuts?.dispose();
        this.shortcuts = null;
        this.modelController = null;
        this.composerController = null;
        this.queueController = null;
        this.rootObserver?.disconnect();
        this.rootObserver = null;
        if (this.saveTimer) {
            clearTimeout(this.saveTimer);
            this.saveTimer = null;
        }
    }

    private exposeDebugHooks() {
        window.__CQ_DEBUG_MODELS = typeof window.__CQ_DEBUG_MODELS === "boolean"
            ? window.__CQ_DEBUG_MODELS
            : false;

        if (!window.__CQ_DEBUG_MODELS) return;

        window.cqShowModelDebugPopup = (models) => {
            this.modelController?.showModelDebugPopup(models);
        };
    }
}

export const bootstrapContent = () => {
    const existing = (window as unknown as { __CQ_RUNTIME__?: unknown }).__CQ_RUNTIME__;

    if (existing && typeof existing === "object") {
        const maybeTeardown = (existing as { teardown?: () => void }).teardown;

        if (typeof maybeTeardown === "function") {
            try {
                maybeTeardown();
            } catch (_) {
                /* ignored */
            }
        }
    }

    const runtime = new ContentRuntime(createContentContext());
    (window as unknown as { __CQ_RUNTIME__?: ContentRuntime }).__CQ_RUNTIME__ = runtime;
    runtime.start();
    return runtime;
};
