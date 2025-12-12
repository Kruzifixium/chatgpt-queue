import { defineUnlistedScript } from "#imports";

interface ProseMirrorSchemaLike {
  nodes?: Record<string, { create: () => unknown }>;
  text(value: string): unknown;
  node(
    type: string,
    attrs?: unknown,
    content?: unknown,
  ): unknown;
}

interface ProseMirrorStateLike {
  schema: ProseMirrorSchemaLike;
  tr: { replaceWith: (from: number, to: number, content: unknown) => unknown };
  doc: { content: { size: number } };
}

interface ProseMirrorViewLike {
  state: ProseMirrorStateLike;
  dispatch(transaction: unknown): void;
  focus(): void;
}

interface ComposerElement extends HTMLElement {
  pmViewDesc?: { editorView?: ProseMirrorViewLike };
  _pmViewDesc?: { editorView?: ProseMirrorViewLike };
}

interface SetPromptMessage {
  type: "CQ_SET_PROMPT";
  text?: string | null;
}

interface GetModelsMessage {
  type: "CQ_GET_MODELS";
  requestId: string;
}

interface ModelsResponseMessage {
  type: "CQ_MODELS_RESPONSE";
  requestId: string;
  payload: unknown | null;
  error?: string;
}

const isSetPromptMessage = (value: unknown): value is SetPromptMessage => {
  return Boolean(
    value &&
      typeof value === "object" &&
      (value as { type?: unknown }).type === "CQ_SET_PROMPT",
  );
};

const isGetModelsMessage = (value: unknown): value is GetModelsMessage => {
  return Boolean(
    value &&
      typeof value === "object" &&
      (value as { type?: unknown }).type === "CQ_GET_MODELS" &&
      typeof (value as { requestId?: unknown }).requestId === "string",
  );
};

const normalizeText = (value: unknown): string => {
  if (typeof value !== "string") return "";
  return value.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
};

const buildDoc = (schema: ProseMirrorSchemaLike, text: string) => {
  const lines = normalizeText(text).split("\n");
  const hardBreakNode = schema.nodes?.hardBreak;
  if (hardBreakNode) {
    const nodes: unknown[] = [];
    lines.forEach((line, idx) => {
      if (idx > 0) nodes.push(hardBreakNode.create());
      if (line) nodes.push(schema.text(line));
    });
    const paragraph = nodes.length > 0
      ? schema.node("paragraph", null, nodes)
      : schema.node("paragraph");
    return schema.node("doc", null, [paragraph]);
  }
  const paragraphs = lines.map((line) => {
    if (!line) return schema.node("paragraph");
    return schema.node("paragraph", null, schema.text(line));
  });
  if (paragraphs.length === 0) {
    paragraphs.push(schema.node("paragraph"));
  }
  return schema.node("doc", null, paragraphs);
};

const renderFallback = (element: HTMLElement, text: string) => {
  const lines = normalizeText(text).split("\n");
  element.innerHTML = "";
  if (lines.length === 0) lines.push("");
  const paragraph = document.createElement("p");
  const preserveSpacing = (value: string) =>
    value.replace(/ {2,}/g, (match) => ` ${"\u00a0".repeat(match.length - 1)}`);
  lines.forEach((line, idx) => {
    if (idx > 0) paragraph.appendChild(document.createElement("br"));
    if (line) {
      paragraph.appendChild(document.createTextNode(preserveSpacing(line)));
    } else if (idx === 0) {
      paragraph.appendChild(document.createElement("br"));
    }
  });
  if (!paragraph.childNodes.length) {
    paragraph.appendChild(document.createElement("br"));
  }
  element.appendChild(paragraph);
  const last = element.lastElementChild;
  if (last) {
    let trailing = last.querySelector("br:last-of-type");
    if (!trailing) {
      trailing = document.createElement("br");
      last.appendChild(trailing);
    }
    trailing.classList.add("ProseMirror-trailingBreak");
  }
  element.dispatchEvent(new Event("input", { bubbles: true }));
  element.focus();
};

const resolveEditorView = (
  element: HTMLElement | null,
): ProseMirrorViewLike | null => {
  if (!element) return null;
  const candidate = element as ComposerElement;
  return (
    candidate.pmViewDesc?.editorView ||
    candidate._pmViewDesc?.editorView ||
    null
  );
};

const resolveReactQueryEntryData = async (entry: unknown): Promise<unknown | null> => {
  if (!entry || typeof entry !== "object") return null;

  const thenable = (entry as { then?: unknown }).then;

  if (typeof thenable === "function") {
    try {
      return await (entry as Promise<unknown>);
    } catch (_) {
      return null;
    }
  }

  const record = entry as Record<string, unknown>;

  const state = record.state as Record<string, unknown> | undefined;
  if (state && state.data) return state.data as unknown;

  if (record.data) return record.data as unknown;

  if (record.value) return record.value as unknown;

  const promise = record.promise as Promise<unknown> | undefined;
  if (promise && typeof promise.then === "function") {
    try {
      return await promise;
    } catch (_) {
      return null;
    }
  }

  const getter = record.get as (() => unknown) | undefined;
  if (getter && typeof getter === "function") {
    try {
      return getter();
    } catch (_) {
      return null;
    }
  }

  return null;
};

const collectCacheEntries = (cache: unknown): Array<[string, unknown]> => {
  if (!cache || typeof cache !== "object") return [];

  if (cache instanceof Map) {
    return Array.from(cache.entries()).map(([key, value]) => [String(key), value]);
  }

  const maybeMap = cache as {
    keys?: () => Iterable<unknown>;
    get?: (key: unknown) => unknown;
  };

  if (typeof maybeMap.keys === "function" && typeof maybeMap.get === "function") {
    const entries: Array<[string, unknown]> = [];

    try {
      for (const key of maybeMap.keys()) {
        entries.push([String(key), maybeMap.get(key)]);
      }
    } catch (_) {
      /* ignored */
    }

    return entries;
  }

  const obj = cache as Record<string, unknown>;

  const entries = Object.entries(obj);

  const names = Object.getOwnPropertyNames(obj);

  names.forEach((name) => {
    if (entries.some(([key]) => key === name)) return;

    entries.push([name, obj[name]]);
  });

  return entries;
};

const extractModelsFromQueryClient = async (client: unknown): Promise<unknown | null> => {
  if (!client || typeof client !== "object") return null;

  const queryClient = client as {
    getQueryCache?: () => { findAll?: () => Array<Record<string, unknown>> } | null;
  };

  try {
    const cache = queryClient.getQueryCache?.();
    const queries = cache?.findAll?.() || [];

    for (const query of queries) {
      const queryKey = JSON.stringify(query.queryKey || query.queryHash || "");

      if (!queryKey.toLowerCase().includes("models")) continue;

      const state = query.state as Record<string, unknown> | undefined;

      if (state?.data) return state.data;
    }
  } catch (_) {
    return null;
  }

  return null;
};

const extractModelsPayload = async (): Promise<unknown | null> => {
  try {
    const cache = (window as unknown as { __REACT_QUERY_CACHE__?: unknown })
      .__REACT_QUERY_CACHE__;

    if (cache && typeof cache === "object") {
      const entries = collectCacheEntries(cache);

      for (const [key, entry] of entries) {
        const lowerKey = String(key || "").toLowerCase();

        if (!lowerKey.includes("models")) continue;

        const data = await resolveReactQueryEntryData(entry);

        if (data && typeof data === "object") {
          const maybePayload = (data as Record<string, unknown>).data || data;

          if (maybePayload && typeof maybePayload === "object") {
            return maybePayload;
          }
        }
      }

      const clientDerived = await extractModelsFromQueryClient(cache);
      if (clientDerived) return clientDerived;
    }

    const nextData = (window as unknown as { __NEXT_DATA__?: unknown }).__NEXT_DATA__;

    const dehydrated = (nextData as Record<string, unknown> | undefined)?.props as
      | Record<string, unknown>
      | undefined;

    const pageProps = dehydrated?.pageProps as Record<string, unknown> | undefined;

    const dehydratedState = pageProps?.dehydratedState as Record<string, unknown> | undefined;

    const queries = dehydratedState?.queries as unknown[] | undefined;

    if (Array.isArray(queries)) {
      for (const query of queries) {
        if (!query || typeof query !== "object") continue;

        const q = query as Record<string, unknown>;

        const queryKey = JSON.stringify(q.queryKey || "");

        if (!queryKey.toLowerCase().includes("models")) continue;

        const state = q.state as Record<string, unknown> | undefined;

        if (state?.data) return state.data;
      }
    }

    return null;
  } catch (_) {
    return null;
  }
};

export default defineUnlistedScript(() => {
  window.addEventListener(
    "message",
    (event: MessageEvent<unknown>) => {
      if (event.source !== window) return;

      if (isSetPromptMessage(event.data)) {
        const editor = document.querySelector<HTMLElement>(
          '#prompt-textarea.ProseMirror[contenteditable="true"]',
        );
        const view = resolveEditorView(editor);
        const text = normalizeText(event.data.text ?? "");

        try {
          if (view?.state) {
            const { state } = view;
            const docNode = buildDoc(state.schema, text);
            const transaction = state.tr.replaceWith(
              0,
              state.doc.content.size,
              (docNode as { content?: unknown })?.content ?? docNode,
            );
            view.dispatch(transaction);
            view.focus();
          } else if (editor) {
            renderFallback(editor, text);
          }
        } finally {
          window.postMessage({ type: "CQ_SET_PROMPT_DONE" }, "*");
        }

        return;
      }

      if (isGetModelsMessage(event.data)) {
        const requestId = event.data.requestId;

        void (async () => {
          let payload: unknown | null = null;
          let error: string | undefined;

          try {
            payload = await extractModelsPayload();
          } catch (err) {
            error = err instanceof Error ? err.message : String(err);
          }

          const response: ModelsResponseMessage = {
            type: "CQ_MODELS_RESPONSE",
            requestId,
            payload,
            ...(error ? { error } : {}),
          };

          window.postMessage(response, "*");
        })();
      }
    },
    false,
  );
});
