import { createModelMenuController, MODEL_DROPDOWN_ID } from "../lib/models/menu";
import { isPlanAtLeast, type UserPlan } from "../lib/constants/models";
import type { QueueState } from "../lib/state";
import type {
    QueueModelDefinition,
    QueueModelGroupMeta,
} from "../lib/types";
import { sleep } from "../lib/utils";
import type { Emit, ModelElements } from "./types";

declare global {
    interface Window {
        __CQ_DEBUG_MODELS?: boolean;
        cqShowModelDebugPopup?: (models: QueueModelDefinition[]) => void;
        cqForceDynamicModelsRefresh?: () => Promise<QueueModelDefinition[]>;
    }
}

export interface ModelControllerContext {
    state: QueueState;
    emitStateChange: Emit;
    refreshControls: () => void;
    saveState: (identifier?: string | null) => void;
    dispatchPointerAndMousePress: (target: Element | null) => void;
    dispatchKeyboardEnterPress: (target: Element | null) => void;
}

export interface ModelController {
    modelMenuController: ReturnType<typeof createModelMenuController>;
    normalizeModelId: (value: unknown) => string;
    applyModelIdAlias: (value: string | null | undefined) => string;
    supportsThinkingForModel: (
        modelId: string | null | undefined,
        label?: string | null,
    ) => boolean;
    resolveCurrentModelButtonValue: () => string;
    labelForModel: (id: string | null | undefined, fallback?: string) => string;
    openModelDropdownForAnchor: (
        anchor: HTMLElement,
        options?: {
            selectedModelId?: string | null;
            onSelect?: (model: QueueModelDefinition) => void;
        },
    ) => Promise<void>;
    ensureModelOptions: (options?: { force?: boolean }) => Promise<QueueModelDefinition[]>;
    ensureModel: (modelId: string | null | undefined) => Promise<boolean>;
    markModelSelected: (id: string, label?: string) => void;
    scheduleHeaderModelSync: (delay?: number) => void;
    ensureModelSwitcherObserver: () => void;
    dedupeModelsForDisplay: (models: QueueModelDefinition[]) => QueueModelDefinition[];
    resolveModelOrder: (model: QueueModelDefinition) => number;
    activateMenuItem: (item: Element | null) => boolean;
    openModelSwitcherDropdown: () => boolean;
    getCurrentModelId: () => string | null;
    getCurrentModelLabel: () => string;
    showModelDebugPopup: (models: QueueModelDefinition[]) => void;
    detectUserPlan: () => UserPlan;
    dispose: () => void;
}

const MODEL_BUTTON_FALLBACK_LABEL = "Detecting…";
const HEADER_MODEL_SYNC_DEBOUNCE_MS = 150;
const HEADER_LABEL_SEPARATORS = ["·", "|", "/", "-", "–", "—", "·", ":"];

export const initModelController = (ctx: ModelControllerContext): ModelController => {
    const {
        state: STATE,
        emitStateChange,
        refreshControls,
        saveState,
        dispatchPointerAndMousePress,
        dispatchKeyboardEnterPress,
    } = ctx;

    let currentModelId: string | null = null;
    let currentModelLabel = "";
    let modelSwitcherObserver: MutationObserver | null = null;
    let observedModelSwitcherButton: HTMLButtonElement | null = null;
    let headerModelSyncTimer = 0;
    let headerModelSyncInFlight = false;
    let lastSyncedHeaderLabelSignature = "";
    let lastLoggedMarkModelId: string | null = null;
    let lastLoggedMarkModelLabel = "";
    let lastLoggedCurrentModelId: string | null = "__unset__";
    let lastLoggedCurrentModelLabel = "__unset__";
	    let modelChangeClickListener: ((event: Event) => void) | null = null;
	    let cachedUserPlan: UserPlan | null = null;
	    let planDetectionObserver: MutationObserver | null = null;
	    let modelSwitcherPresenceObserver: MutationObserver | null = null;

    let dynamicModelsAttemptCount = 0;
    let dynamicModelsCache: QueueModelDefinition[] | null = null;
    let dynamicModelsRetryScheduled = false;

    const normalizeModelId = (value: unknown): string =>
        String(value ?? "")
            .trim()
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "-");

    const applyModelIdAlias = (value: string | null | undefined): string => {
        return String(value ?? "");
    };

    const resolveModelElements = (): ModelElements => ({
        switcherButtons: queryModelSwitcherButtons(),
        menuRoot: findModelMenuRoot(),
    });

    const supportsThinkingForModel = (
        modelId: string | null | undefined,
        _label?: string | null,
    ): boolean => {
        if (!modelId) return false;

        const canonical = normalizeModelId(applyModelIdAlias(modelId));

        const info =
            STATE.models.find(
                (model) => normalizeModelId(model.id) === canonical,
            ) || null;

        const efforts = info?.thinkingEfforts;

        if (Array.isArray(efforts) && efforts.length) {
            if (typeof info?.configurableThinkingEffort === "boolean") {
                return info.configurableThinkingEffort;
            }

            return true;
        }

        return false;
    };

    const isModelDebugEnabled = (): boolean => {
        try {
            if (typeof window !== "object") return false;
            if (typeof window.__CQ_DEBUG_MODELS === "boolean") {
                return window.__CQ_DEBUG_MODELS;
            }
            const stored = window.localStorage?.getItem("cq:model-debug");
            return stored === "true";
        } catch (_) {
            return false;
        }
    };

    const logModelDebug = (...parts: unknown[]) => {
        if (!isModelDebugEnabled()) return;
        try {
            if (typeof console === "object" && typeof console.info === "function") {
                console.info("[cq][models]", ...parts);
            }
        } catch (_) {
            /* ignored */
        }
    };

    interface ModelsResponseMessage {
        type: "CQ_MODELS_RESPONSE";
        requestId: string;
        payload: unknown | null;
        error?: string;
    }

    const isModelsResponseMessage = (
        value: unknown,
    ): value is ModelsResponseMessage => {
        return Boolean(
            value &&
                typeof value === "object" &&
                (value as { type?: unknown }).type === "CQ_MODELS_RESPONSE" &&
                typeof (value as { requestId?: unknown }).requestId === "string",
        );
    };

    const requestModelsPayloadFromPage = (
        timeoutMs = 2500,
    ): Promise<unknown | null> =>
        new Promise((resolve) => {
            const requestId = `cq-models-${Date.now()}-${Math.random()
                .toString(16)
                .slice(2)}`;

            let settled = false;

            const onMessage = (event: MessageEvent<unknown>) => {
                if (event.source !== window) return;

                if (!isModelsResponseMessage(event.data)) return;

                if (event.data.requestId !== requestId) return;

                settled = true;

                window.removeEventListener("message", onMessage);

                resolve(event.data.payload || null);
            };

            window.addEventListener("message", onMessage);

            try {
                window.postMessage({ type: "CQ_GET_MODELS", requestId }, "*");
            } catch (_) {
                settled = true;
                window.removeEventListener("message", onMessage);
                resolve(null);
                return;
            }

            window.setTimeout(() => {
                if (settled) return;

                settled = true;

                window.removeEventListener("message", onMessage);

                resolve(null);
            }, timeoutMs);
        });

    const resolveCategoriesFromPayload = (payload: unknown): unknown[] => {
        if (!payload || typeof payload !== "object") return [];

        const record = payload as Record<string, unknown>;

        if (Array.isArray(record.categories)) return record.categories;

        const data = record.data;

        if (data && typeof data === "object") {
            const nested = data as Record<string, unknown>;

            if (Array.isArray(nested.categories)) return nested.categories;
        }

        return [];
    };

    const resolveModelsMapFromPayload = (
        payload: unknown,
    ): unknown => {
        if (!payload || typeof payload !== "object") return null;

        const record = payload as Record<string, unknown>;

        if (record.models) return record.models;

        const data = record.data;

        if (data && typeof data === "object") {
            const nested = data as Record<string, unknown>;

            if (nested.models) return nested.models;
        }

        return null;
    };

    const deriveDynamicModelsFromPayload = (
        payload: unknown,
    ): QueueModelDefinition[] | null => {
        const categories = resolveCategoriesFromPayload(payload);

        const modelsMap = resolveModelsMapFromPayload(payload);

        const modelsInfo = new Map<string, Record<string, unknown>>();

        if (modelsMap instanceof Map) {
            Array.from(modelsMap.entries()).forEach(([key, info]) => {
                if (typeof key !== "string" || !key.trim()) return;

                if (info && typeof info === "object") {
                    modelsInfo.set(key, info as Record<string, unknown>);
                } else {
                    modelsInfo.set(key, {});
                }
            });
        } else if (modelsMap && typeof modelsMap === "object") {
            Object.entries(modelsMap as Record<string, unknown>).forEach(([key, info]) => {
                if (!key || !key.trim()) return;

                if (info && typeof info === "object") {
                    modelsInfo.set(key, info as Record<string, unknown>);
                } else {
                    modelsInfo.set(key, {});
                }
            });
        }

        const models: QueueModelDefinition[] = [];

        categories.forEach((category, index) => {
            if (!category || typeof category !== "object") return;

            const cat = category as Record<string, unknown>;

            const defaultModel =
                typeof cat.defaultModel === "string" ? cat.defaultModel : null;

            const supportedModelsRaw = Array.isArray(cat.supportedModels)
                ? cat.supportedModels
                : [];

            const supportedModels = supportedModelsRaw.filter(
                (value): value is string => typeof value === "string" && value.trim() !== "",
            );

            const supportedFirst = supportedModels[0] || null;

            const slug = defaultModel || supportedFirst;

            if (!slug) return;

            const label =
                (typeof cat.label === "string" && cat.label.trim()) ||
                (typeof cat.title === "string" && cat.title.trim()) ||
                slug;

            const shortLabel =
                typeof cat.shortLabel === "string" ? cat.shortLabel.trim() : null;

            const shorterLabel =
                typeof cat.shorterLabel === "string" ? cat.shorterLabel.trim() : null;

            const renderHeaderType =
                typeof cat.renderHeaderType === "string"
                    ? cat.renderHeaderType.trim()
                    : null;

            let headerLabel = label;

            const lowerHeaderType = renderHeaderType?.toLowerCase() || "";

            if (lowerHeaderType.includes("shorter") && shorterLabel) {
                headerLabel = shorterLabel;
            } else if (lowerHeaderType.includes("short") && shortLabel) {
                headerLabel = shortLabel;
            }

            const description =
                (typeof cat.tagline === "string" && cat.tagline.trim()) ||
                (typeof cat.description === "string" && cat.description.trim()) ||
                null;

            const subscriptionLevel =
                typeof cat.subscriptionLevel === "string"
                    ? cat.subscriptionLevel.trim()
                    : null;

            const subcategory =
                typeof cat.subcategory === "string" && cat.subcategory.trim()
                    ? cat.subcategory.trim()
                    : null;

            const info = modelsInfo.get(slug) || {};

            const configurableThinkingEffort =
                typeof info.configurableThinkingEffort === "boolean"
                    ? info.configurableThinkingEffort
                    : null;

            const thinkingEffortsRaw = Array.isArray(info.thinkingEfforts)
                ? info.thinkingEfforts
                : [];

            const thinkingEfforts = thinkingEffortsRaw
                .map((entry) => {
                    if (!entry || typeof entry !== "object") return null;

                    const record = entry as Record<string, unknown>;

                    const id =
                        typeof record.thinking_effort === "string"
                            ? record.thinking_effort.trim()
                            : "";

                    if (!id) return null;

                    const optionShortLabel =
                        typeof record.short_label === "string"
                            ? record.short_label.trim()
                            : "";

                    const optionFullLabel =
                        typeof record.full_label === "string"
                            ? record.full_label.trim()
                            : "";

                    const optionLabel =
                        optionShortLabel ||
                        optionFullLabel ||
                        id;

                    const optionDescription =
                        typeof record.description === "string"
                            ? record.description.trim()
                            : undefined;

                    return {
                        id,
                        label: optionLabel,
                        ...(optionDescription ? { description: optionDescription } : {}),
                        ...(optionShortLabel ? { shortLabel: optionShortLabel } : {}),
                        ...(optionFullLabel ? { fullLabel: optionFullLabel } : {}),
                    };
                })
                .filter(
                    (value): value is NonNullable<typeof value> => value !== null,
                );

            const definition: QueueModelDefinition = {
                id: slug,
                label,
                ...(description ? { description } : {}),
                ...(shortLabel ? { shortLabel } : {}),
                ...(shorterLabel ? { shorterLabel } : {}),
                ...(headerLabel ? { headerLabel } : {}),
                ...(renderHeaderType ? { renderHeaderType } : {}),
                ...(subscriptionLevel ? { subscriptionLevel } : {}),
                ...(supportedModels.length ? { supportedModels } : {}),
                ...(subcategory
                    ? {
                          group: normalizeModelId(subcategory),
                          groupLabel: subcategory,
                      }
                    : {}),
                ...(thinkingEfforts.length ? { thinkingEfforts } : {}),
                ...(configurableThinkingEffort !== null
                    ? { configurableThinkingEffort }
                    : {}),
                order: index,
            };

            models.push(definition);
        });

        if (models.length) return models;

        if (!modelsInfo.size) return null;

        Array.from(modelsInfo.entries()).forEach(([key, info], index) => {
            if (!key || !key.trim()) return;

            const label =
                (typeof info.title === "string" && info.title.trim()) ||
                key;

            const description =
                typeof info.description === "string"
                    ? info.description.trim()
                    : null;

            const configurableThinkingEffort =
                typeof info.configurableThinkingEffort === "boolean"
                    ? info.configurableThinkingEffort
                    : null;

            const thinkingEffortsRaw = Array.isArray(info.thinkingEfforts)
                ? info.thinkingEfforts
                : [];

            const thinkingEfforts = thinkingEffortsRaw
                .map((entry) => {
                    if (!entry || typeof entry !== "object") return null;

                    const record = entry as Record<string, unknown>;

                    const id =
                        typeof record.thinking_effort === "string"
                            ? record.thinking_effort.trim()
                            : "";

                    if (!id) return null;

                    const optionShortLabel =
                        typeof record.short_label === "string"
                            ? record.short_label.trim()
                            : "";

                    const optionFullLabel =
                        typeof record.full_label === "string"
                            ? record.full_label.trim()
                            : "";

                    const optionLabel =
                        optionShortLabel ||
                        optionFullLabel ||
                        id;

                    const optionDescription =
                        typeof record.description === "string"
                            ? record.description.trim()
                            : undefined;

                    return {
                        id,
                        label: optionLabel,
                        ...(optionDescription ? { description: optionDescription } : {}),
                        ...(optionShortLabel ? { shortLabel: optionShortLabel } : {}),
                        ...(optionFullLabel ? { fullLabel: optionFullLabel } : {}),
                    };
                })
                .filter(
                    (value): value is NonNullable<typeof value> => value !== null,
                );

            models.push({
                id: key,
                label,
                ...(description ? { description } : {}),
                ...(thinkingEfforts.length ? { thinkingEfforts } : {}),
                ...(configurableThinkingEffort !== null
                    ? { configurableThinkingEffort }
                    : {}),
                order: index,
            });
        });

        return models.length ? models : null;
    };

    const ensureDynamicModels = async (
        options: { force?: boolean } = {},
    ): Promise<QueueModelDefinition[] | null> => {
        if (dynamicModelsCache && !options.force) return dynamicModelsCache;

        const payload = await requestModelsPayloadFromPage();

        if (!payload) {
            logModelDebug("dynamic-models:no-payload");
            return null;
        }

        const derived = deriveDynamicModelsFromPayload(payload);

        if (!derived || derived.length < 2) {
            logModelDebug("dynamic-models:empty", derived);
            return null;
        }

        const deduped = dedupeModelsForDisplay(
            derived.map((model, index) => ({
                ...model,
                order: Number.isFinite(model.order) ? Number(model.order) : index,
            })),
        );

        if (!deduped.length) return null;

        dynamicModelsCache = deduped;

        return deduped;
    };

    const isElementVisible = (element: Element | null): element is HTMLElement => {
        if (!(element instanceof HTMLElement)) return false;

        const style = window.getComputedStyle(element);

        if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
            return false;
        }

        if (style.pointerEvents === "none") return false;

        const rect = element.getBoundingClientRect();

        return rect.width > 0 && rect.height > 0;
    };

    const isThinkingRelatedElement = (node: Element | null): boolean => {
        if (!(node instanceof Element)) return false;

        const candidates: Array<string | null | undefined> = [
            node.getAttribute("aria-label"),
            node.getAttribute("data-testid"),
            node.getAttribute("title"),
            node.textContent,
        ];

        const normalized = candidates
            .map((value) => (value || "").trim().toLowerCase())
            .filter(Boolean)
            .join(" ");

        if (normalized.includes("thinking")) return true;

        const role = node.getAttribute("role");
        if (role === "menuitemradio" || role === "menuitem") {
            if (normalized.includes("think")) return true;
        }

        return false;
    };

    const isThinkingInteraction = (node: Element | null): boolean => {
        let cursor: Element | null = node;

        for (let depth = 0; cursor && depth < 6; depth += 1) {
            if (isThinkingRelatedElement(cursor)) return true;
            cursor = cursor.parentElement;
        }

        return false;
    };

    const isComposerFooterInteraction = (node: Element | null): boolean => {
        if (!(node instanceof Element)) return false;

        return !!node.closest('[data-testid="composer-footer-actions"]');
    };

    const queryModelSwitcherButtons = (): HTMLButtonElement[] =>
        Array.from(
            document.querySelectorAll<HTMLButtonElement>(
                'button[data-testid="model-switcher-dropdown-button"]',
            ),
        );

    const findPreferredModelSwitcherButton = () => {
        const { switcherButtons } = resolveModelElements();
        const visible = switcherButtons.filter((btn) => isElementVisible(btn));
        if (!switcherButtons.length) {
            logModelDebug("model switcher button missing", {
                timestamp: Date.now(),
            });
            return null;
        }
        if (visible.length) return visible[0];
        return switcherButtons[0];
    };

    const getActiveFocusableElement = (): HTMLElement | null => {
        if (!(document.activeElement instanceof HTMLElement)) return null;
        return document.activeElement;
    };

    const restoreFocusIfAllowed = (
        element: Element | null,
        guard?: () => boolean,
    ): boolean => {
        if (!(element instanceof HTMLElement)) return false;
        if (!element.isConnected) return false;
        if (typeof guard === "function" && !guard()) return false;
        element.focus({ preventScroll: true });
        return true;
    };

    const findModelMenuRoot = (): HTMLElement | null => {
        const selectors = [
            "[data-radix-menu-content]",
            "[data-radix-dropdown-menu-content]",
            '[role="menu"]',
            '[role="listbox"]',
        ];
        for (const root of document.querySelectorAll(selectors.join(","))) {
            if (!(root instanceof HTMLElement)) continue;
            if (root.id === MODEL_DROPDOWN_ID || root.closest(`#${MODEL_DROPDOWN_ID}`)) {
                continue;
            }
            if (root.querySelector('[data-testid^="model-switcher-"]')) return root;
        }
        return null;
    };

    const waitForModelMenu = (timeoutMs = 1500): Promise<HTMLElement | null> =>
        new Promise<HTMLElement | null>((resolve) => {
            const start = performance.now();
            logModelDebug("waitForModelMenu:start", {
                timeoutMs,
            });
            const tick = () => {
                const root = findModelMenuRoot();
                if (root) {
                    logModelDebug("waitForModelMenu:resolved", {
                        elapsed: performance.now() - start,
                        menuId: root.id || null,
                    });
                    resolve(root);
                    return;
                }
                if (performance.now() - start >= timeoutMs) {
                    logModelDebug("waitForModelMenu:timeout", {
                        elapsed: performance.now() - start,
                    });
                    resolve(null);
                    return;
                }
                requestAnimationFrame(tick);
            };
            tick();
        });

    const lookupMenuItemAcrossRoots = (modelId: string): HTMLElement | null => {
        const selector = `[role="menuitem"][data-testid="model-switcher-${escapeCss(modelId)}"]`;
        for (const root of document.querySelectorAll("[data-radix-menu-content]")) {
            if (
                root instanceof HTMLElement &&
                (root.id === MODEL_DROPDOWN_ID || root.closest(`#${MODEL_DROPDOWN_ID}`))
            ) {
                continue;
            }
            const match = root.querySelector<HTMLElement>(selector);
            if (match) return match;
        }
        return null;
    };

    const findClosedSubmenuTrigger = (visited: Set<HTMLElement>): HTMLElement | null => {
        const submenus = document.querySelectorAll(
            '[role="menuitem"][data-testid$="-submenu"]',
        );
        for (const trigger of submenus) {
            if (!(trigger instanceof HTMLElement)) continue;
            if (trigger.getAttribute("aria-expanded") === "true") continue;
            if (visited.has(trigger)) continue;
            return trigger;
        }
        return null;
    };

    const dispatchPointerAndMousePressSafe = (target: Element | null) => {
        dispatchPointerAndMousePress(target);
    };

    const dispatchKeyboardEnterPressSafe = (target: Element | null) => {
        dispatchKeyboardEnterPress(target);
    };

    const openSubmenuTrigger = async (trigger: HTMLElement | null): Promise<boolean> => {
        if (!(trigger instanceof HTMLElement)) return false;
        const alreadyOpen = trigger.getAttribute("aria-expanded") === "true";
        const controlsId = trigger.getAttribute("aria-controls") || "";
        if (!alreadyOpen) {
            dispatchPointerAndMousePressSafe(trigger);
            await sleep(12);
        }
        if (trigger.getAttribute("aria-expanded") !== "true") {
            dispatchPointerAndMousePressSafe(trigger);
        }
        const root = controlsId
            ? document.getElementById(controlsId)
            : trigger.parentElement;
        const item = root?.querySelector?.(
            '[role="menuitem"][data-testid^="model-switcher-"]',
        );
        if (alreadyOpen) return !!item;
        return !!item;
    };

    const waitForModelMenuItem = async (
        menu: HTMLElement | null,
        modelId: string,
        timeoutMs = 1200,
    ): Promise<HTMLElement | null> => {
        const start = performance.now();
        const visited = new Set<HTMLElement>();
        const lookup = (): HTMLElement | null => {
            if (menu) {
                const direct = menu.querySelector<HTMLElement>(
                    `[role="menuitem"][data-testid="model-switcher-${escapeCss(modelId)}"]`,
                );
                if (direct) return direct;
            }
            const cross = lookupMenuItemAcrossRoots(modelId);
            if (cross) return cross;
            return null;
        };
        let target = lookup();
        while (!target && performance.now() - start < timeoutMs) {
            const submenuTrigger = findClosedSubmenuTrigger(visited);
            if (!submenuTrigger) break;
            visited.add(submenuTrigger);
            await openSubmenuTrigger(submenuTrigger);
            await sleep(40);
            target = lookup();
        }
        return target;
    };

    const isDropdownVisiblyOpen = (button: HTMLElement | null) => {
        if (!(button instanceof HTMLElement)) return false;
        const ariaExpanded = button.getAttribute("aria-expanded") === "true";
        const menu = document.getElementById(MODEL_DROPDOWN_ID);
        const menuVisible =
            menu instanceof HTMLElement &&
            menu.getBoundingClientRect().height > 0 &&
            menu.dataset.state === "open";
        const buttons = queryModelSwitcherButtons();
        const someButtonExpanded = buttons.some(
            (candidate) => candidate.getAttribute("aria-expanded") === "true",
        );
        const dropdownInDOM = findModelMenuRoot();
        return (
            ariaExpanded ||
            menuVisible ||
            someButtonExpanded ||
            !!dropdownInDOM ||
            !!document.querySelector('[data-testid="model-switcher"]')
        );
    };
    const setModelSwitcherOpenState = (button: HTMLElement | null, shouldOpen = true) => {
        if (!(button instanceof HTMLElement)) return false;
        const desired = !!shouldOpen;
        if (desired === isDropdownVisiblyOpen(button)) {
            return true;
        }
        button.focus?.({ preventScroll: true });
        logModelDebug("setModelSwitcherOpenState:attempt", {
            desired,
            ariaExpanded: button.getAttribute("aria-expanded"),
        });
        const attempt = () => {
            const state = isDropdownVisiblyOpen(button);
            return state === desired;
        };
        const trySequence = () => {
            dispatchPointerAndMousePressSafe(button);
            if (attempt()) return true;
            dispatchKeyboardEnterPressSafe(button);
            if (attempt()) return true;
            button.click();
            return attempt();
        };
        let success = trySequence();
        if (!success && !desired) {
            document.dispatchEvent(
                new KeyboardEvent("keydown", {
                    bubbles: true,
                    cancelable: true,
                    key: "Escape",
                    code: "Escape",
                }),
            );
            success = attempt();
        }
        logModelDebug("setModelSwitcherOpenState:result", {
            success,
            desired,
        });
        return success;
    };

    const openModelSwitcherDropdown = (): boolean => {
        modelMenuController.close();
        const button = findPreferredModelSwitcherButton();
        if (!(button instanceof HTMLElement)) return false;
        const opened = setModelSwitcherOpenState(button, true);
        if (!opened) return false;
        button.focus?.({ preventScroll: false });
        return true;
    };

    const modelMenuController = createModelMenuController({
        normalizeModelId,
        dedupeModels: (models) => dedupeModelsForDisplay(models),
        resolveModelOrder: (model) => resolveModelOrder(model),
        resolveHeading: (models, selectedModelId) =>
            resolveModelDropdownHeading(models, selectedModelId),
        getGroupMeta: (groupId) => STATE.modelGroups?.[groupId],
        log: logModelDebug,
    });

    const useModelMenu = async <T>(
        operation: (menu: HTMLElement, button: HTMLButtonElement) => Promise<T> | T,
    ): Promise<T | null> => {
        const button = findPreferredModelSwitcherButton();
        if (!button) {
            logModelDebug("useModelMenu:button-missing");
            return null;
        }
        const wasOpen = isDropdownVisiblyOpen(button);
        logModelDebug("useModelMenu:begin", {
            wasOpen,
            buttonState: button.getAttribute("aria-expanded"),
        });
        let previousFocus = getActiveFocusableElement();
        if (previousFocus === button) previousFocus = null;
        let openedByUs = false;
        if (!wasOpen) {
            openedByUs = true;
            const toggled = setModelSwitcherOpenState(button, true);
            logModelDebug("useModelMenu:toggle-open", {
                toggled,
            });
        }
        const menu = await waitForModelMenu();
        if (!menu) {
            logModelDebug("useModelMenu:no-menu", {
                openedByUs,
                wasOpen,
            });
            if (!wasOpen && openedByUs) {
                setModelSwitcherOpenState(button, false);
            }
            return null;
        }
        logModelDebug("useModelMenu:menu-ready", {
            openedByUs,
            wasOpen,
            menuId: menu.id || null,
        });
        let result: T | null = null;
        try {
            result = await operation(menu, button);
        } finally {
            if (!wasOpen && openedByUs) {
                logModelDebug("useModelMenu:closing-menu");
                setModelSwitcherOpenState(button, false);
                restoreFocusIfAllowed(previousFocus, () => {
                    const active = document.activeElement;
                    if (!(active instanceof HTMLElement)) return true;
                    if (active === button) return true;
                    if (active === document.body) return true;
                    return !!active.closest("[data-radix-menu-content]");
                });
            }
        }
        return result;
    };

    const activateMenuItem = (item: Element | null): boolean => {
        if (!(item instanceof HTMLElement)) return false;
        item.focus?.({ preventScroll: true });
        dispatchPointerAndMousePressSafe(item);
        if (!item.isConnected) return true;
        dispatchKeyboardEnterPressSafe(item);
        if (!item.isConnected) return true;
        item.click();
        return true;
    };

    const getModelNodeLabel = (node: Element | null | undefined): string => {
        if (!node) return "";
        const text = node.textContent || "";
        const lines = text
            .split("\n")
            .map((line: string) => line.trim())
            .filter(Boolean);
        return lines[0] || text.trim();
    };

    const waitForModelMenuItemWithTimeout = async (
        menu: HTMLElement,
        modelId: string,
        timeoutMs: number,
    ) => waitForModelMenuItem(menu, modelId, timeoutMs);

    const ensureModel = async (modelId: string | null | undefined) => {
        if (!modelId) return true;
        const targetModelId = applyModelIdAlias(modelId);
        await ensureModelOptions();
        const targetNormalized = normalizeModelId(targetModelId);
        if (
            targetNormalized &&
            normalizeModelId(currentModelId) === targetNormalized
        ) {
            return true;
        }
        const result = await useModelMenu(async (menu) => {
            const item = await waitForModelMenuItemWithTimeout(menu, targetModelId, 3000);
            if (!item) {
                return false;
            }
            const label = getModelNodeLabel(item) || targetModelId;
            activateMenuItem(item);
            await sleep(120);
            markModelSelected(modelId, label);
            return true;
        });
        return !!result;
    };

    const normalizeModelLabelSignature = (value: unknown): string =>
        String(value || "")
            .replace(/chatgpt/gi, "")
            .replace(/[•·|/:\-–—]+/g, " ")
            .replace(/\s+/g, " ")
            .trim()
            .toLowerCase();

    const extractHeaderLabelSignatures = (label: string | null | undefined): string[] => {
        const signatures = new Set<string>();
        const base = normalizeModelLabelSignature(label);
        if (base) signatures.add(base);
        const safeLabel = String(label ?? "");
        const parts = [safeLabel];
        HEADER_LABEL_SEPARATORS.forEach((sep) => {
            safeLabel.split(sep).forEach((part) => parts.push(part));
        });
        parts.forEach((part) => {
            const sig = normalizeModelLabelSignature(part);
            if (sig) signatures.add(sig);
        });
        return Array.from(signatures);
    };

    const tokenizeSignature = (signature: string | null | undefined): string[] => {
        if (!signature) return [];
        return signature
            .split(" ")
            .map((token) => token.trim())
            .filter(Boolean);
    };

    const collectDigitsFromValue = (value: unknown): string[] => {
        if (!value) return [];
        return (String(value).match(/\d+/g) || []).map((digit) => digit.trim()).filter(Boolean);
    };

    interface ModelSignatureMeta {
        labelSignature: string;
        descriptionSignature: string;
        idSignature: string;
        tokens: Set<string>;
        digits: Set<string>;
    }

    const buildModelSignatureMeta = (model: QueueModelDefinition): ModelSignatureMeta => {
        const labelSignature = normalizeModelLabelSignature(model?.label);
        const descriptionSignature = normalizeModelLabelSignature(model?.description);
        const idSignature = normalizeModelLabelSignature(model?.id);
        const tokens = new Set<string>();
        [labelSignature, descriptionSignature, idSignature].forEach((signature) => {
            tokenizeSignature(signature).forEach((token) => tokens.add(token));
        });
        const digits = new Set<string>();
        [labelSignature, descriptionSignature, idSignature, model?.id].forEach((signature) => {
            collectDigitsFromValue(signature).forEach((digit) => digits.add(digit));
        });
        return {
            labelSignature,
            descriptionSignature,
            idSignature,
            tokens,
            digits,
        };
    };

    const scoreModelSignatureMatch = (
        signatures: string[],
        headerTokensList: string[][],
        headerDigits: Set<string>,
        meta: ModelSignatureMeta,
    ): number => {
        if (!meta) return 0;
        const headerTokens = new Set<string>();
        headerTokensList.forEach((tokens) =>
            tokens.forEach((token) => headerTokens.add(token)),
        );
        if (!headerTokens.size && !headerDigits.size) return 0;
        const candidateTokens = meta.tokens;
        const candidateDigits = meta.digits;
        if (!candidateTokens.size && !candidateDigits.size) return 0;
        let score = 0;
        signatures.forEach((signature) => {
            if (signature) {
                const { idSignature, labelSignature, descriptionSignature } = meta;
                if (idSignature === signature) score += 3;
                if (labelSignature === signature) score += 4;
                if (descriptionSignature === signature) score += 2;
            }
        });
        headerTokens.forEach((token) => {
            if (candidateTokens.has(token)) {
                score += 3;
            }
        });
        if (headerDigits.size) {
            let digitMatches = 0;
            headerDigits.forEach((digit) => {
                if (meta.digits.has(digit)) digitMatches += 1;
            });
            if (digitMatches) {
                score += 5 + digitMatches * 5;
            } else if (score > 0) {
                score -= 5;
            }
        }
        return score;
    };

    const findModelMatchByLabelSignature = (
        signatureInput: string | string[] | null | undefined,
        models: QueueModelDefinition[] = STATE.models,
    ): QueueModelDefinition | null => {
        const signatures = (Array.isArray(signatureInput) ? signatureInput : [signatureInput]).filter(
            (value): value is string => typeof value === "string" && value.trim().length > 0,
        );
        if (!signatures.length || !Array.isArray(models)) return null;
        const headerTokensList = signatures.map((signature) => tokenizeSignature(signature));
        const headerDigits = new Set<string>();
        signatures.forEach((signature) => {
            collectDigitsFromValue(signature).forEach((digit) => headerDigits.add(digit));
        });
        let bestModel: QueueModelDefinition | null = null;
        let bestScore = 0;
        models.forEach((model) => {
            const meta = buildModelSignatureMeta(model);
            const score = scoreModelSignatureMatch(
                signatures,
                headerTokensList,
                headerDigits,
                meta,
            );
            if (score > bestScore) {
                bestScore = score;
                bestModel = model;
            } else if (score === bestScore && score > 0 && bestModel) {
                const currentSelected = !!model.selected;
                const bestSelected = !!bestModel.selected;
                if (currentSelected && !bestSelected) {
                    bestModel = model;
                }
            }
        });
        return bestScore > 0 ? bestModel : null;
    };

    const logModelSyncEvent = (event: string, payload: Record<string, unknown> = {}) => {
        try {
            console.info("[cq][debug] headerModelSync", {
                event,
                timestamp: Date.now(),
                currentModelId,
                currentModelLabel,
                ...payload,
            });
        } catch (_) {
            /* ignored */
        }
    };

    const applyHeaderLabelAliases = (label: string | null | undefined): string =>
        String(label || "").trim();

    const setCurrentModel = (id: string | null, label = "") => {
        const pendingId = id || null;
        const pendingLabel = label || "";
        if (
            pendingId !== lastLoggedCurrentModelId ||
            pendingLabel !== lastLoggedCurrentModelLabel
        ) {
            console.info("[cq][debug] setCurrentModel", {
                timestamp: Date.now(),
                id: pendingId,
                label: pendingLabel,
            });
            lastLoggedCurrentModelId = pendingId;
            lastLoggedCurrentModelLabel = pendingLabel;
        }
        currentModelId = id || null;
	        if (!id) {
	            currentModelLabel = label || "";
	            return;
	        }
	        const info = getModelById(id);
	        const displayLabel = buildDisplayLabel(info);
	        currentModelLabel =
	            displayLabel || label || info?.label || currentModelLabel || id;
	    };

    const markModelSelected = (id: string, label = "") => {
        if (!id) return;
        const labelText = label || "";
        if (
            id !== lastLoggedMarkModelId ||
            labelText !== lastLoggedMarkModelLabel
        ) {
            console.info("[cq][debug] markModelSelected", {
                timestamp: Date.now(),
                id,
                label: labelText,
            });
            lastLoggedMarkModelId = id;
            lastLoggedMarkModelLabel = labelText;
        }
        const canonicalId = applyModelIdAlias(id);
        const targetNormalized = normalizeModelId(canonicalId);
        let found = false;
        STATE.models = STATE.models.map((model) => {
            const match = normalizeModelId(model.id) === targetNormalized;
            if (match) {
                found = true;
                return {
                    ...model,
                    selected: true,
                    label: label || model.label || model.id,
                };
            }
            if (model.selected) {
                return { ...model, selected: false };
            }
            return model;
        });
        if (!found) {
            STATE.models.push({
                id: canonicalId,
                label: label || canonicalId,
                selected: true,
            });
        }
        setCurrentModel(canonicalId, label || canonicalId);
    };

    const getModelById = (id: string | null | undefined): QueueModelDefinition | null => {
        if (!id) return null;
        const normalized = normalizeModelId(id);
        return (
            STATE.models.find(
                (model) => normalizeModelId(model.id) === normalized,
            ) || null
        );
    };

	    const buildDisplayLabel = (
	        info: QueueModelDefinition | null | undefined,
	    ): string | null => {
	        if (!info) return null;

	        const headerType = String(info.renderHeaderType || "")
	            .trim()
	            .toLowerCase();

	        let candidate =
	            info.headerLabel ||
	            (headerType.includes("shorter") ? info.shorterLabel : null) ||
	            (headerType.includes("short") ? info.shortLabel : null) ||
	            info.label ||
	            info.shorterLabel ||
	            info.shortLabel ||
	            info.id ||
	            null;

	        candidate = String(candidate || "").trim();

	        if (!candidate) return null;

	        return candidate;
	    };

    const labelForModel = (id: string | null | undefined, fallback = ""): string => {
        const fallbackLabel = fallback || "";
        if (!id) return fallbackLabel;
        if (fallbackLabel) return fallbackLabel;
        if (
            normalizeModelId(currentModelId) === normalizeModelId(id) &&
            currentModelLabel
        ) {
            return currentModelLabel;
        }
        const info = getModelById(id);
        const displayLabel = buildDisplayLabel(info);
        if (displayLabel) return displayLabel;
        return fallbackLabel || id;
    };

    const resolveModelDropdownHeading = (
        models: QueueModelDefinition[] = STATE.models,
        selectedModelId?: string | null,
    ): string => {
        const slugCandidate =
            selectedModelId ||
            currentModelId ||
            models.find((model) => model.selected)?.id ||
            STATE.models[0]?.id ||
            "";
        if (!slugCandidate) return "Models";
        const normalized = slugCandidate.toLowerCase();
        if (normalized.startsWith("gpt-")) {
            const parts = normalized.split("-");
            const numericRun = [];
            for (let i = 1; i < parts.length; i += 1) {
                const token = parts[i];
                if (/^\d+$/.test(token)) {
                    numericRun.push(token);
                    continue;
                }
                break;
            }
            if (numericRun.length >= 2) {
                return `GPT-${numericRun.join(".")}`;
            }
            if (numericRun.length === 1) {
                return `GPT-${numericRun[0].toUpperCase()}`;
            }
            if (parts[1]) {
                return `GPT-${parts[1].toUpperCase()}`;
            }
            return "GPT";
        }
        return slugCandidate.toUpperCase();
    };

    const dedupeModelsForDisplay = (models: QueueModelDefinition[]): QueueModelDefinition[] => {
        const map = new Map<string, QueueModelDefinition>();
        models.forEach((model) => {
            if (!model?.id) return;
            const canonicalKey = normalizeModelId(applyModelIdAlias(model.id));
            if (!canonicalKey) return;
            const existing = map.get(canonicalKey);
            if (!existing) {
                map.set(canonicalKey, model);
                return;
            }
            const existingIsAlias =
                normalizeModelId(existing.id) !== canonicalKey;
            const currentIsAlias =
                normalizeModelId(model.id) !== canonicalKey;
            let preferCurrent = false;
            if (currentIsAlias && !existingIsAlias) {
                preferCurrent = true;
            } else if (currentIsAlias === existingIsAlias) {
                if (!!model.selected && !existing.selected) {
                    preferCurrent = true;
                }
            }
            if (preferCurrent) {
                map.set(canonicalKey, model);
            }
        });
        return Array.from(map.values());
    };

	const isAutoModelDefinition = (model: QueueModelDefinition): boolean => {
	    const label = String(model?.label || "").trim().toLowerCase();
	    if (label === "auto") return true;

	    const description = String(model?.description || "").trim().toLowerCase();
	    if (description.includes("decides how long to think")) return true;

	    return false;
	};

	const resolveModelOrder = (model: QueueModelDefinition): number => {
	    const baseOrder = Number.isFinite(model?.order)
	        ? Number(model.order)
	        : Number.MAX_SAFE_INTEGER;

	    if (isAutoModelDefinition(model)) {
	        return baseOrder - 0.5;
	    }

	    return baseOrder;
	};

const KNOWN_MODEL_DESCRIPTIONS = [
    "Decides how long to think",
    "Answers right away",
    "Thinks longer for better answers",
    "Research-grade intelligence",
];

const stripKnownModelDescriptions = (value: string): string => {
    const text = value || "";
    const lower = text.toLowerCase();

    for (const description of KNOWN_MODEL_DESCRIPTIONS) {
        const normalizedDescription = description.toLowerCase();
        const index = lower.lastIndexOf(normalizedDescription);

        if (index !== -1 && index + normalizedDescription.length === lower.length) {
            const trimmed = text.slice(0, index).trim();

            if (trimmed) {
                return trimmed;
            }
        }
    }

    return text;
};

const readCurrentModelLabelFromHeader = () => {
    const button = findPreferredModelSwitcherButton();
    if (!(button instanceof HTMLElement)) return "";
    const aria = button.getAttribute("aria-label") || "";
    const ariaMatch = aria.match(/current model is (.+)$/i);
    if (ariaMatch && ariaMatch[1]) {
        const trimmed = ariaMatch[1].trim();

        return stripKnownModelDescriptions(trimmed);
    }
    const highlight = button.querySelector(
        ".text-token-text-tertiary, span[class*='text-token-text-tertiary']",
    );
    if (highlight && highlight.textContent) {
        const trimmed = highlight.textContent.trim();

        return stripKnownModelDescriptions(trimmed);
    }
    const text = button.textContent || "";
    const stripped = text.replace(/chatgpt/i, "").trim();

    return stripKnownModelDescriptions(stripped);
};

    const resolveCurrentModelButtonValue = () => {
        const headerLabel = applyHeaderLabelAliases(
            readCurrentModelLabelFromHeader(),
        );
        if (headerLabel) return headerLabel;
        const directLabel =
            (currentModelId &&
                labelForModel(
                    currentModelId,
                    currentModelLabel || currentModelId,
                )) ||
            currentModelLabel ||
            "";
        if (directLabel) return directLabel;
        if (currentModelId) return currentModelId;
        const selected =
            STATE.models.find((model) => model.selected) || STATE.models[0];
        if (selected) {
            return (
                selected.label ||
                selected.modelLabel ||
                selected.id ||
                MODEL_BUTTON_FALLBACK_LABEL
            );
        }
        return MODEL_BUTTON_FALLBACK_LABEL;
    };

    const scheduleHeaderModelSync = (delay: number = HEADER_MODEL_SYNC_DEBOUNCE_MS) => {
        if (headerModelSyncTimer) {
            window.clearTimeout(headerModelSyncTimer);
        }
        headerModelSyncTimer = window.setTimeout(() => {
            headerModelSyncTimer = 0;
            void syncCurrentModelFromHeader();
        }, delay);
    };

    const ensureNativeModelResetListener = () => {
        if (modelChangeClickListener) return;

        modelChangeClickListener = (event: Event) => {
            const target = event.target;

            if (!(target instanceof Element)) return;

            if (
                !isThinkingInteraction(target) &&
                !isComposerFooterInteraction(target)
            )
                return;

            void syncCurrentModelFromHeader();

            scheduleHeaderModelSync(0);

            window.setTimeout(() => scheduleHeaderModelSync(180), 180);
            window.setTimeout(() => scheduleHeaderModelSync(500), 500);
            window.setTimeout(() => scheduleHeaderModelSync(1100), 1100);
        };

        document.addEventListener("click", modelChangeClickListener, true);
    };

    const syncCurrentModelFromHeader = async () => {
        if (headerModelSyncInFlight) return;
        const label = applyHeaderLabelAliases(readCurrentModelLabelFromHeader());
        const signatures = extractHeaderLabelSignatures(label);
        const signatureKey = signatures.join("|");
        logModelSyncEvent("start", {
            label,
            signatureCount: signatures.length,
        });
        if (!signatures.length) {
            logModelSyncEvent("no-signatures", { label });
            return;
        }
        if (signatureKey === lastSyncedHeaderLabelSignature && currentModelId) {
            logModelSyncEvent("skip-unchanged", {
                signatureKey,
                label,
            });
            return;
        }
        headerModelSyncInFlight = true;
        try {
            const existingMatch = findModelMatchByLabelSignature(signatures);
            if (existingMatch) {
                lastSyncedHeaderLabelSignature = signatureKey;
                logModelSyncEvent("existing-match", {
                    matchId: existingMatch.id,
                    matchLabel: existingMatch.label || null,
                });
                const nextLabel = label || existingMatch.label || "";
                if (
                    normalizeModelId(existingMatch.id) !==
                        normalizeModelId(currentModelId) ||
                    (nextLabel && nextLabel !== currentModelLabel)
                ) {
                    markModelSelected(existingMatch.id, nextLabel);
                    refreshControls();
                } else {
                    logModelSyncEvent("existing-match-unchanged", {
                        matchId: existingMatch.id,
                    });
                }
                return;
            }
            logModelSyncEvent("existing-match-miss", {
                signatureKey,
                label,
            });
            const cachedModels = await ensureModelOptions();
            logModelSyncEvent("post-cache-fetch", {
                cachedModelCount: cachedModels.length,
            });
            let selectedMatch =
                cachedModels.find((model) => model.selected) ||
                findModelMatchByLabelSignature(signatures, cachedModels);
            if (!selectedMatch) {
                logModelSyncEvent("refresh-model-list", {});
                const refreshedModels = await ensureModelOptions({ force: true });
                logModelSyncEvent("post-refresh-fetch", {
                    refreshedModelCount: refreshedModels.length,
                });
                selectedMatch =
                    refreshedModels.find((model) => model.selected) ||
                    findModelMatchByLabelSignature(signatures, refreshedModels);
            }
            if (selectedMatch) {
                const nextLabel = label || selectedMatch.label || "";
                lastSyncedHeaderLabelSignature = signatureKey;
                logModelSyncEvent("selected-match", {
                    matchId: selectedMatch.id,
                    matchLabel: nextLabel || null,
                });
                if (
                    normalizeModelId(selectedMatch.id) !==
                        normalizeModelId(currentModelId) ||
                    (nextLabel && nextLabel !== currentModelLabel)
                ) {
                    markModelSelected(selectedMatch.id, nextLabel);
                    refreshControls();
                } else {
                    logModelSyncEvent("selected-match-unchanged", {
                        matchId: selectedMatch.id,
                    });
                }
            } else {
                logModelSyncEvent("no-match-found", {
                    signatureKey,
                    label,
                });
            }
        } catch (error) {
            console.info("[cq][debug] header model sync error", error);
        } finally {
            headerModelSyncInFlight = false;
        }
    };

    const disconnectModelSwitcherObserver = () => {
        if (modelSwitcherObserver) {
            modelSwitcherObserver.disconnect();
            modelSwitcherObserver = null;
        }
        observedModelSwitcherButton = null;
    };

    const disconnectModelSwitcherPresenceObserver = () => {
        if (modelSwitcherPresenceObserver) {
            modelSwitcherPresenceObserver.disconnect();
            modelSwitcherPresenceObserver = null;
        }
    };

    const ensureModelSwitcherPresenceObserver = () => {
        if (modelSwitcherPresenceObserver) return;

        const handlePresenceChange = () => {
            const before = observedModelSwitcherButton;

            ensureModelSwitcherObserver();

            const after = observedModelSwitcherButton;

            if (after && after !== before) {
                scheduleHeaderModelSync(0);
            }
        };

        modelSwitcherPresenceObserver = new MutationObserver(() => {
            handlePresenceChange();
        });

        if (document.body) {
            modelSwitcherPresenceObserver.observe(document.body, {
                childList: true,
                subtree: true,
            });
        }

        handlePresenceChange();
    };

    const ensureModelSwitcherObserver = () => {
        const button = findPreferredModelSwitcherButton();
        if (!button) {
            disconnectModelSwitcherObserver();
            return;
        }
        if (observedModelSwitcherButton === button) return;
        disconnectModelSwitcherObserver();
        observedModelSwitcherButton = button;
        modelSwitcherObserver = new MutationObserver(() => {
            scheduleHeaderModelSync();
        });
        modelSwitcherObserver.observe(button, {
            attributes: true,
            childList: true,
            subtree: true,
            characterData: true,
        });
        scheduleHeaderModelSync(0);
    };

    const applyDefaultModelToQueueIfMissing = () => {
        if (!currentModelId) return false;
        let updated = false;
        STATE.queue.forEach((entry) => {
            if (!entry.model) {
                entry.model = currentModelId;
                entry.modelLabel = currentModelLabel;
                updated = true;
            }
        });
        if (updated) saveState();
        return updated;
    };

    const syncModelMenuStructure = (
        models: QueueModelDefinition[] = STATE.models,
    ) => {
        const sectionOrder = new Map<string, number>();
        const groupOrder = new Map<string, QueueModelGroupMeta>();
        models.forEach((model) => {
            const order = Number.isFinite(model?.order)
                ? Number(model.order)
                : Number.MAX_SAFE_INTEGER;
            if (model?.group) {
                const key = model.group;
                const label = model.groupLabel || model.group;
                const existing = groupOrder.get(key);
                if (existing || existing === undefined) {
                    if (!existing || order < existing.order) {
                        groupOrder.set(key, { label, order });
                    }
                } else {
                    groupOrder.set(key, { label, order });
                }
            }
            const sectionName = String(model?.section || "").trim();
            if (!sectionName) return;
            if (!sectionOrder.has(sectionName)) {
                sectionOrder.set(sectionName, order);
            }
        });
        STATE.modelSections = Array.from(sectionOrder.entries())
            .sort((a, b) => a[1] - b[1])
            .map(([name]) => name);
        STATE.modelGroups = Array.from(groupOrder.entries())
            .sort((a, b) => a[1].order - b[1].order)
            .reduce<Record<string, QueueModelGroupMeta>>((acc, [key, meta]) => {
                acc[key] = meta;
                return acc;
            }, {});
    };

    const buildModelList = (
        definitions: QueueModelDefinition[],
        selectedId: string | null = null,
    ): QueueModelDefinition[] => {
        const normalizedSelected = normalizeModelId(selectedId || "");
        let hasSelection = false;
        const models = definitions.map((model, index) => {
            const normalizedId = normalizeModelId(model.id);
            const selected =
                normalizedSelected !== "" && normalizedId === normalizedSelected;
            if (selected) hasSelection = true;
            return {
                ...model,
                order: Number.isFinite(model.order) ? Number(model.order) : index,
                selected,
            };
        });
        if (!hasSelection && models.length) {
            models[0].selected = true;
        }
        return models;
    };

    const ensureModelOptions = async (options: { force?: boolean } = {}) => {
        const shouldRefresh =
            options.force ||
            !STATE.models.length ||
            (!dynamicModelsCache && dynamicModelsAttemptCount < 4);
        if (!shouldRefresh) return STATE.models;

        const forceRefresh = !!options.force;
        let definitions: QueueModelDefinition[] | null = null;

        if (forceRefresh || (!dynamicModelsCache && dynamicModelsAttemptCount < 4)) {
            dynamicModelsAttemptCount += 1;

            definitions = await ensureDynamicModels({ force: forceRefresh });

        } else if (dynamicModelsCache) {
            definitions = dynamicModelsCache;
        }

        if (!definitions) {
            console.info("[cq][debug] ensureModelOptions:start", {
                timestamp: Date.now(),
                source: "dynamic-missing",
                currentModelId,
                forced: forceRefresh,
            });

            if (
                !forceRefresh &&
                !dynamicModelsRetryScheduled &&
                dynamicModelsAttemptCount < 4
            ) {
                dynamicModelsRetryScheduled = true;

                window.setTimeout(() => {
                    dynamicModelsRetryScheduled = false;
                    void ensureModelOptions({ force: true });
                }, 1800);
            }

            return STATE.models;
        }

        console.info("[cq][debug] ensureModelOptions:start", {
            timestamp: Date.now(),
            source: "dynamic",
            currentModelId,
            forced: forceRefresh,
        });

        const previousSignature = JSON.stringify(
            STATE.models.map((model) => ({
                id: model.id,
                label: model.label,
            })),
        );
        const preferredId =
            currentModelId ||
            STATE.models.find((model) => model.selected)?.id ||
            definitions[0]?.id ||
            null;

        logModelDebug("ensureModelOptions:using-dynamic", {
            count: definitions.length,
            preferredId,
        });

        STATE.models = buildModelList(definitions, preferredId);
        syncModelMenuStructure(STATE.models);
        const selectedModel =
            STATE.models.find((model) => model.selected) || STATE.models[0] || null;
        if (selectedModel) {
            setCurrentModel(selectedModel.id, selectedModel.label);
        }
        console.info("[cq][debug] ensureModelOptions:updated", {
            timestamp: Date.now(),
            currentModelId,
            currentModelLabel,
            modelCount: STATE.models.length,
        });
        const queueUpdated = applyDefaultModelToQueueIfMissing();
        const newSignature = JSON.stringify(
            STATE.models.map((model) => ({ id: model.id, label: model.label })),
        );
        const signatureChanged = newSignature !== previousSignature;
        if (queueUpdated || signatureChanged) {
            emitStateChange("models:update", {
                queueUpdated,
                signatureChanged,
            });
        } else {
            refreshControls();
        }
        return STATE.models;
    };

    const openModelDropdownForAnchor = async (
        anchor: HTMLElement,
        {
            selectedModelId = null,
            onSelect,
        }: { selectedModelId?: string | null; onSelect?: (model: QueueModelDefinition) => void } = {},
    ) => {
	        if (!(anchor instanceof HTMLElement)) return;
	        try {
	            const models = await ensureModelOptions();
	            if (!Array.isArray(models) || !models.length) return;

	            const userPlan = detectUserPlan();

	            const filteredModels = models.filter((model) =>
	                isPlanAtLeast(userPlan, model.subscriptionLevel),
	            );

	            const modelsForDisplay =
	                filteredModels.length > 0 ? filteredModels : models;

	            modelMenuController.toggle({
	                anchor,
	                models: modelsForDisplay,
	                selectedModelId,
	                onSelect,
	            });
        } catch (error) {
            console.warn("[cq] Failed to open model dropdown", error);
            modelMenuController.close();
        }
    };

    const closeModelDebugPopup = () => {
        document.getElementById("cq-model-debug")?.remove();
    };

    const showModelDebugPopup = (models: QueueModelDefinition[]) => {
        closeModelDebugPopup();
        const overlay = document.createElement("div");
        overlay.id = "cq-model-debug";
        overlay.style.position = "fixed";
        overlay.style.inset = "0";
        overlay.style.zIndex = "2147483647";
        overlay.style.background = "rgba(15,15,20,0.45)";
        overlay.style.backdropFilter = "blur(2px)";
        overlay.style.display = "flex";
        overlay.style.alignItems = "center";
        overlay.style.justifyContent = "center";

        const panel = document.createElement("div");
        panel.style.maxWidth = "520px";
        panel.style.width = "min(90vw, 520px)";
        panel.style.maxHeight = "80vh";
        panel.style.background = "#fff";
        panel.style.borderRadius = "16px";
        panel.style.boxShadow = "0 20px 45px rgba(0,0,0,0.25)";
        panel.style.padding = "20px";
        panel.style.color = "#111";
        panel.style.fontFamily =
            '"Inter", system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
        panel.style.display = "flex";
        panel.style.flexDirection = "column";
        panel.style.gap = "12px";

        const header = document.createElement("div");
        header.style.display = "flex";
        header.style.justifyContent = "space-between";
        header.style.alignItems = "center";

        const title = document.createElement("h2");
        title.textContent = "Available models";
        title.style.fontSize = "18px";
        title.style.margin = "0";

        const closeBtn = document.createElement("button");
        closeBtn.type = "button";
        closeBtn.textContent = "Close";
        closeBtn.style.border = "none";
        closeBtn.style.background = "#efefef";
        closeBtn.style.borderRadius = "8px";
        closeBtn.style.padding = "6px 14px";
        closeBtn.style.cursor = "pointer";
        closeBtn.addEventListener("click", () => closeModelDebugPopup());

        header.append(title, closeBtn);

        const list = document.createElement("div");
        list.style.overflowY = "auto";
        list.style.maxHeight = "60vh";
        list.style.padding = "4px";
        list.style.border = "1px solid rgba(17,17,17,0.1)";
        list.style.borderRadius = "12px";

        if (!models.length) {
            const empty = document.createElement("p");
            empty.textContent = "No models available.";
            list.appendChild(empty);
        } else {
            models.forEach((model) => {
                const row = document.createElement("div");
                row.style.display = "flex";
                row.style.justifyContent = "space-between";
                row.style.gap = "12px";
                row.style.padding = "8px 4px";
                row.style.borderBottom = "1px solid rgba(17,17,17,0.08)";
                const left = document.createElement("div");
                left.textContent = model.label || model.id;
                left.style.fontWeight = model.selected ? "600" : "500";
                const right = document.createElement("div");
                right.textContent = model.id;
                right.style.fontFamily = "monospace";
                right.style.fontSize = "12px";
                row.append(left, right);
                list.appendChild(row);
            });
        }

        panel.append(header, list);
        overlay.appendChild(panel);
        overlay.addEventListener("click", (event) => {
            if (event.target === overlay) closeModelDebugPopup();
        });
        document.addEventListener(
            "keydown",
            function onKey(event) {
                if (event.key === "Escape") {
                    document.removeEventListener("keydown", onKey, true);
                    closeModelDebugPopup();
                }
            },
            { once: true, capture: true },
        );
        document.body.appendChild(overlay);
        closeBtn.focus({ preventScroll: true });
    };

    ensureNativeModelResetListener();

    window.cqShowModelDebugPopup = showModelDebugPopup;

    window.cqForceDynamicModelsRefresh = async () => {
        const models = await ensureModelOptions({ force: true });
        return models;
    };

    const getCurrentModelId = () => currentModelId;

    const getCurrentModelLabel = () => currentModelLabel;

    const openModelDropdownForAnchorSafe = async (
        anchor: HTMLElement,
        options?: {
            selectedModelId?: string | null;
            onSelect?: (model: QueueModelDefinition) => void;
        },
    ) => openModelDropdownForAnchor(anchor, options || {});

    const USER_MENU_SELECTOR_CANDIDATES = [
        '[data-testid="user-menu"]',
        '[data-testid="accounts-profile-button"]',
        '[data-testid="profile-button"]',
        '[data-testid="settings-profile-button"]',
    ];

    const normalizePlanText = (node: Element | null): string => {
        if (!node) return "";
        const textParts: string[] = [];
        const textContent = node.textContent?.trim();
        if (textContent) textParts.push(textContent);
        const ariaLabel = node.getAttribute("aria-label");
        if (ariaLabel) textParts.push(ariaLabel.trim());
        const title = node.getAttribute("title");
        if (title) textParts.push(title.trim());
        const tier = node.getAttribute("data-subscription-tier");
        if (tier) textParts.push(tier.trim());
        return textParts.join(" ").toLowerCase();
    };

    const logDetectedUserPlan = (plan: UserPlan, options: { cached?: boolean } = {}) => {
        try {
            const suffix = options.cached ? " (cached)" : "";
            console.info(`[cq][plan] detected plan${suffix}: ${plan}`);
        } catch (_) {
            /* ignored */
        }
    };

    const detectUserPlanFromDom = (): UserPlan | null => {
        const userMenu = USER_MENU_SELECTOR_CANDIDATES.map((selector) =>
            document.querySelector(selector),
        ).find((node): node is Element => !!node);

        if (!userMenu) {
            return null;
        }

        const text = normalizePlanText(userMenu);

        if (text.includes("enterprise")) return "enterprise";
        if (text.includes("business")) return "team";
        if (text.includes("team")) return "team";
        if (text.includes("pro")) return "pro";
        if (text.includes("plus")) return "plus";
        if (text.includes("go")) return "go";

        return null;
    };

    const disconnectPlanDetectionObserver = () => {
        if (planDetectionObserver) {
            planDetectionObserver.disconnect();
            planDetectionObserver = null;
        }
    };

    const ensurePlanDetectionObserver = () => {
        if (cachedUserPlan || planDetectionObserver) return;
        const tryResolvePlan = () => {
            if (cachedUserPlan) {
                disconnectPlanDetectionObserver();
                return;
            }
            const detected = detectUserPlanFromDom();
            if (detected) {
                cachedUserPlan = detected;
                logDetectedUserPlan(cachedUserPlan);
                emitStateChange("plan:detected", { plan: cachedUserPlan });
                disconnectPlanDetectionObserver();
            }
        };
        planDetectionObserver = new MutationObserver(() => {
            tryResolvePlan();
        });
        if (document.body) {
            planDetectionObserver.observe(document.body, {
                childList: true,
                subtree: true,
            });
        }
        tryResolvePlan();
    };

    const detectUserPlan = (): UserPlan => {
        if (cachedUserPlan) {
            logDetectedUserPlan(cachedUserPlan, { cached: true });
            return cachedUserPlan;
        }
        const detected = detectUserPlanFromDom();
        if (detected) {
            cachedUserPlan = detected;
            logDetectedUserPlan(cachedUserPlan);
            emitStateChange("plan:detected", { plan: cachedUserPlan });
            disconnectPlanDetectionObserver();
            return cachedUserPlan;
        }
        ensurePlanDetectionObserver();
        return "free";
    };

    ensurePlanDetectionObserver();
    ensureModelSwitcherPresenceObserver();

    const dispose = () => {
        if (headerModelSyncTimer) {
            window.clearTimeout(headerModelSyncTimer);
            headerModelSyncTimer = 0;
        }

        if (modelChangeClickListener) {
            document.removeEventListener("click", modelChangeClickListener, true);
            modelChangeClickListener = null;
        }

        disconnectModelSwitcherObserver();
        disconnectModelSwitcherPresenceObserver();
        modelMenuController.close();
        closeModelDebugPopup();
        window.cqShowModelDebugPopup = undefined;
        window.cqForceDynamicModelsRefresh = undefined;
        disconnectPlanDetectionObserver();
    };

    return {
        modelMenuController,
        normalizeModelId,
        applyModelIdAlias,
        supportsThinkingForModel,
        resolveCurrentModelButtonValue,
        labelForModel,
        openModelDropdownForAnchor: openModelDropdownForAnchorSafe,
        ensureModelOptions,
        ensureModel,
        markModelSelected,
        scheduleHeaderModelSync,
        ensureModelSwitcherObserver,
        dedupeModelsForDisplay,
        resolveModelOrder,
        activateMenuItem,
        openModelSwitcherDropdown,
        getCurrentModelId,
        getCurrentModelLabel,
        showModelDebugPopup,
        detectUserPlan,
        dispose,
    };
};

const escapeCss = (value: unknown): string => {
    const str = String(value ?? "");
    if (typeof CSS !== "undefined" && typeof CSS.escape === "function")
        return CSS.escape(str);
    return str.replace(/[^a-zA-Z0-9_\-]/g, (ch) => `\\${ch}`);
};
