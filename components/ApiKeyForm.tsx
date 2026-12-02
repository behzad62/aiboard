"use client";

import { useEffect, useMemo, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Copy } from "lucide-react";
import { ProviderCapabilityTable } from "@/components/ProviderCapabilityTable";
import { ModelMetadataEditor } from "@/components/ModelMetadataEditor";
import { applySupplementalCatalogMetadata, fetchSupplementalCatalogMetadata } from "@/lib/client/model-metadata-enrichment";
import { ProviderModelOptions } from "@/components/ProviderModelOptions";
import { missingModelMetadata, validateModelMetadataOverrides, type ModelMetadataValues } from "@/lib/providers/model-metadata";
import { TOOL_RUNTIME_CHANGED_EVENT } from "@/lib/client/tool-runtime";
import { completeSuggestedValue } from "@/lib/client/suggestion-completion";
import type { ModelInfo } from "@/lib/providers/base";
import type { ProviderCapabilityStatusRow } from "@/lib/providers/capability-status";
import { ACCOUNT_RUNNER_VERSION, getProviderDefinition } from "@/lib/providers/provider-registry";
import { getModelRuntimeBehavior } from "@/lib/providers/runtime-behavior";
import { normalizeProviderModelId } from "@/lib/client/providers";
import {
  availableModelCatalogSortOptions,
  sortModelCatalog,
  type ModelCatalogSortId,
} from "@/lib/client/model-catalog-sort";
import {
  fetchProviderModelCatalog,
  discoveryMetadataFromCatalogModel,
  persistProviderCatalogModels,
  saveModelMetadataOverrides,
  getModelMetadataOverrides,
  fetchChatGPTAccountStatus,
  switchChatGPTAccount,
  getLauncherAccountRunnerConnection,
  type ChatGPTAccountStatus,
  type OpenRouterCatalogModel,
  refreshProviderModelCapabilities,
  resolveProviderCapabilityStatus,
  saveProviderKey,
  validateProvider,
} from "@/lib/client/settings-api";
import { getUserSettings } from "@/lib/client/store";

function acceptSuggestionFromKey(
  event: ReactKeyboardEvent<HTMLInputElement | HTMLTextAreaElement>,
  value: string,
  suggestion: string | undefined,
  onAccept: (value: string) => void,
  multiline = false,
) {
  if (!suggestion) return;
  const next = completeSuggestedValue({
    value,
    suggestion,
    key: event.key,
    selectionStart: event.currentTarget.selectionStart,
    selectionEnd: event.currentTarget.selectionEnd,
    multiline,
    shiftKey: event.shiftKey,
    altKey: event.altKey,
    ctrlKey: event.ctrlKey,
    metaKey: event.metaKey,
  });
  if (next == null) return;
  event.preventDefault();
  onAccept(next);
}

function suggestionAtEnd(
  value: string,
  suggestion: string | undefined,
  multiline = false,
): string | null {
  if (!suggestion) return null;
  return completeSuggestedValue({
    value,
    suggestion,
    key: "ArrowRight",
    selectionStart: value.length,
    selectionEnd: value.length,
    multiline,
  });
}

export interface ProviderConfig {
  providerId: string;
  name: string;
  models: ModelInfo[];
  enabledModelIds?: string[];
  hasKey: boolean;
  keyHint?: string | null;
  baseURL?: string | null;
  runnerTokenHint?: string | null;
  modelIds?: string[];
  defaultModel?: string | null;
  enabled: boolean;
  lastValidationSucceeded?: boolean | null;
  lastValidatedAt?: string | null;
}

interface AccountRunnerLoginResponse {
  ok?: boolean;
  url?: string;
  verificationUrl?: string;
  deviceCode?: string;
  userCode?: string;
  expiresIn?: number;
  instructions?: string;
  error?: string;
}

interface DeviceLoginPrompt {
  code: string;
  verificationUrl?: string;
  copied: boolean;
}

interface ApiKeyFormProps {
  provider: ProviderConfig;
  onSaved: () => Promise<void> | void;
  onDraftChange?: (providerId: string, patch: { enabled: boolean }) => void;
}

type OpenRouterCatalogFilterId =
  | "structuredOutputs"
  | "imageInput"
  | "documentInput"
  | "reasoningEffort";

const OPENROUTER_CATALOG_FILTERS: Array<{
  id: OpenRouterCatalogFilterId;
  label: string;
  match: (model: OpenRouterCatalogModel) => boolean;
}> = [
  {
    id: "structuredOutputs",
    label: "Structured output",
    match: (model) => model.supportsStructuredOutputs,
  },
  {
    id: "imageInput",
    label: "Image input",
    match: (model) => model.supportsImageInput,
  },
  {
    id: "documentInput",
    label: "File input",
    match: (model) => model.supportsDocumentInput,
  },
  {
    id: "reasoningEffort",
    label: "Reasoning effort",
    match: (model) => model.supportsReasoningEffort,
  },
];

export function ApiKeyForm({ provider, onSaved, onDraftChange }: ApiKeyFormProps) {
  const [apiKey, setApiKey] = useState("");
  const [baseURL, setBaseURL] = useState(provider.baseURL ?? "");
  const [runnerToken, setRunnerToken] = useState("");
  const [modelIdsText, setModelIdsText] = useState((provider.modelIds ?? []).join("\n"));
  const [defaultModel, setDefaultModel] = useState(provider.defaultModel ?? provider.models[0]?.id ?? "");
  const [enabledModelIds, setEnabledModelIds] = useState<string[]>(
    provider.enabledModelIds !== undefined
      ? provider.enabledModelIds
      : provider.models.map((model) => model.id),
  );
  const [enabled, setEnabled] = useState(provider.enabled);
  const [loading, setLoading] = useState(false);
  const [testing, setTesting] = useState(false);
  const [loggingIn, setLoggingIn] = useState(false);
  const [switchingAccount, setSwitchingAccount] = useState(false);
  const [toggling, setToggling] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [deviceLoginPrompt, setDeviceLoginPrompt] = useState<DeviceLoginPrompt | null>(null);
  const [chatgptLoginPrompt, setChatgptLoginPrompt] = useState<{
    url: string;
    copied: boolean;
    startedAccountId: string | null;
    startedUpdatedAt: string | null;
  } | null>(null);
  const [chatgptAccount, setChatgptAccount] = useState("current");
  const [chatgptStatus, setChatgptStatus] = useState<ChatGPTAccountStatus | null>(null);
  const [chatgptStatusError, setChatgptStatusError] = useState<string | null>(null);
  const [openRouterCatalog, setOpenRouterCatalog] = useState<OpenRouterCatalogModel[]>([]);
  const [openRouterCatalogQuery, setOpenRouterCatalogQuery] = useState("");
  const [openRouterCatalogSort, setOpenRouterCatalogSort] = useState<ModelCatalogSortId>("name-asc");
  const [loadingOpenRouterCatalog, setLoadingOpenRouterCatalog] = useState(false);
  const [openRouterCatalogError, setOpenRouterCatalogError] = useState<string | null>(null);
  const [catalogMetadataNote, setCatalogMetadataNote] = useState("");
  const [metadataDrafts, setMetadataDrafts] = useState<Record<string, ModelMetadataValues>>({});
  const [detailsSync, setDetailsSync] = useState<{ loading: boolean; error?: string }>({ loading: false });
  const [capabilityRows, setCapabilityRows] = useState<ProviderCapabilityStatusRow[]>([]);
  const [toolRuntimeRevision, setToolRuntimeRevision] = useState(0);
  const [capabilityLoading, setCapabilityLoading] = useState(false);
  const [capabilityError, setCapabilityError] = useState<string | null>(null);
  const [openRouterCatalogFilters, setOpenRouterCatalogFilters] = useState<
    Record<OpenRouterCatalogFilterId, boolean>
  >({
    structuredOutputs: false,
    imageInput: false,
    documentInput: false,
    reasoningEffort: false,
  });
  const providerDefinition = getProviderDefinition(provider.providerId);
  const accountBacked = Boolean(providerDefinition?.accountRunner);
  // ChatGPT and Copilot reach their account peer through the launcher's connection
  // (OD-32): no URL, token or key is typed or saved for them.
  const baseUrlField = accountBacked ? undefined : providerDefinition?.baseURLField;
  const runnerTokenField = accountBacked ? undefined : providerDefinition?.runnerTokenField;
  const hasModelDiscovery = providerDefinition?.modelDiscovery != null;
  const modelIdsField = useMemo(() => hasModelDiscovery && providerDefinition?.modelIdsField
    ? { ...providerDefinition.modelIdsField, label: "Model ids", suggestedValue: undefined, placeholder: "Browse the catalog or enter model ids",
        hint: "Add models from the current provider catalog, or enter ids manually. Review each model's details below; missing information can be set optionally." }
    : providerDefinition?.modelIdsField, [providerDefinition, hasModelDiscovery]);
  const accountRunner = providerDefinition?.accountRunner;
  const runnerDownload = providerDefinition?.runnerDownload;
  const builtInModels = useMemo(() => hasModelDiscovery ? [] : provider.models.filter(
    (model) => !(provider.modelIds ?? []).includes(model.id)
  ), [hasModelDiscovery, provider.models, provider.modelIds]);
  const builtInModelIds = new Set(builtInModels.map((model) => model.id));
  const isOpenRouter = provider.providerId === "openrouter";

  useEffect(() => {
    if (provider.providerId !== "chatgpt") return;
    const peer = getLauncherAccountRunnerConnection();
    const url = peer?.baseURL ?? "";
    const token = peer?.runnerToken ?? "";
    if (!url || !token) { setChatgptStatus(null); setChatgptStatusError(null); return; }
    const controller = new AbortController();
    const refresh = async () => {
      try {
        const status = await fetchChatGPTAccountStatus(url, token, controller.signal);
        if (controller.signal.aborted) return;
        setChatgptStatus(status);
        setChatgptStatusError(null);
      } catch (error) {
        if (!controller.signal.aborted) {
          setChatgptStatus(null);
          setChatgptStatusError(error instanceof Error ? error.message : "Could not read ChatGPT account status");
        }
      }
    };
    void refresh();
    window.addEventListener("focus", refresh);
    return () => { controller.abort(); window.removeEventListener("focus", refresh); };
  }, [provider.providerId, provider.keyHint]);

  useEffect(() => {
    if (provider.providerId !== "chatgpt" || !chatgptLoginPrompt) return;
    const peer = getLauncherAccountRunnerConnection();
    const url = peer?.baseURL ?? "";
    const token = peer?.runnerToken ?? "";
    if (!url || !token) return;
    const controller = new AbortController();
    const deadline = Date.now() + 5 * 60_000;
    const timer = window.setInterval(async () => {
      if (controller.signal.aborted || Date.now() > deadline) {
        window.clearInterval(timer);
        return;
      }
      try {
        const status = await fetchChatGPTAccountStatus(url, token, controller.signal);
        if (controller.signal.aborted) return;
        setChatgptStatus(status);
        setChatgptStatusError(null);
        const changed =
          status.accountId !== chatgptLoginPrompt.startedAccountId ||
          status.updatedAt !== chatgptLoginPrompt.startedUpdatedAt;
        if (status.lastCallbackError) {
          setChatgptLoginPrompt(null);
          setMessage(`ChatGPT login failed: ${status.lastCallbackError}`);
          window.clearInterval(timer);
        } else if (status.loginPending === false && changed) {
          setChatgptLoginPrompt(null);
          setChatgptAccount("current");
          setMessage(
            status.connected
              ? `Connected ChatGPT account: ${status.email ?? status.accountId ?? "ready"}.`
              : status.message ?? "ChatGPT sign-in finished. Click Test connection."
          );
          window.clearInterval(timer);
        }
      } catch {
        // Keep polling while the user completes OAuth in another browser tab.
      }
    }, 2_000);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [provider.providerId, chatgptLoginPrompt]);

  useEffect(() => {
    setOpenRouterCatalog([]);
    setOpenRouterCatalogQuery("");
  }, [chatgptStatus?.accountId]);

  const parsedModelIds = useMemo(() => [...new Set(modelIdsText
    .split(/[\n,]/)
    .map((m) => normalizeProviderModelId(provider.providerId, m))
    .filter((m) => m.length > 0))], [modelIdsText, provider.providerId]);
  const parsedModelIdSet = new Set(parsedModelIds);
  const selectableModels = useMemo(() => modelIdsField
    ? Array.from(
        new Map(
          [...builtInModels, ...parsedModelIds.map((id) => ({ id, name: openRouterCatalog.find((model) => model.id === id)?.name ?? provider.models.find((model) => model.id === id)?.name ?? id }))].map(
            (model) => [model.id, model]
          )
        ).values()
      )
    : provider.models, [modelIdsField, builtInModels, parsedModelIds, provider.models, openRouterCatalog]);
  const selectableModelIds = useMemo(() => new Set(selectableModels.map((model) => model.id)), [selectableModels]);
  const savedModelIdsText = (provider.modelIds ?? []).join("\n");

  useEffect(() => {
    if (!hasModelDiscovery || !provider.hasKey || !savedModelIdsText) return;
    if (apiKey.trim() || runnerToken.trim() || baseURL.trim() !== (provider.baseURL ?? "").trim()) {
      setDetailsSync({ loading: false });
      return;
    }
    const ids = savedModelIdsText.split("\n");
    const metadata = getUserSettings().discoveredModelMetadata;
    if (ids.every((id) => metadata?.[`${provider.providerId}:${id}`]?.catalogFetchedAt)) return;
    let cancelled = false;
    setDetailsSync({ loading: true });
    void fetchProviderModelCatalog({ providerId: provider.providerId })
      .then(async (catalog) => {
        if (cancelled) return;
        await persistProviderCatalogModels(provider.providerId, catalog.filter((model) => ids.includes(model.id)));
        if (cancelled) return;
        const missing = ids.filter((id) => !catalog.some((model) => model.id === id));
        setDetailsSync({ loading: false, ...(missing.length ? { error: `Catalog did not include: ${missing.join(", ")}. Their details remain unverified.` } : {}) });
      })
      .catch((error) => {
        if (!cancelled) setDetailsSync({ loading: false, error: `Could not verify saved model details: ${error instanceof Error ? error.message : "Catalog request failed"}` });
      });
    return () => { cancelled = true; };
  }, [hasModelDiscovery, provider.hasKey, provider.providerId, provider.keyHint, provider.baseURL, savedModelIdsText, apiKey, runnerToken, baseURL]);

  useEffect(() => {
    setEnabledModelIds((prev) =>
      prev.filter((id) => selectableModelIds.has(id))
    );
  }, [selectableModelIds]);

  useEffect(() => {
    setDefaultModel(provider.defaultModel ?? savedModelIdsText.split("\n")[0] ?? "");
    setBaseURL(provider.baseURL ?? "");
    setRunnerToken("");
    setModelIdsText(savedModelIdsText);
    setOpenRouterCatalog([]);
    setOpenRouterCatalogQuery("");
    setOpenRouterCatalogSort("name-asc");
    setOpenRouterCatalogError(null);
    setCatalogMetadataNote("");
    setOpenRouterCatalogFilters({
        structuredOutputs: false,
      imageInput: false,
      documentInput: false,
      reasoningEffort: false,
    });
  }, [provider.defaultModel, provider.baseURL, provider.providerId, savedModelIdsText]);

  useEffect(() => { setEnabled(provider.enabled); }, [provider.enabled]);

  useEffect(() => {
    const refresh = () => setToolRuntimeRevision((value) => value + 1);
    window.addEventListener(TOOL_RUNTIME_CHANGED_EVENT, refresh);
    return () => window.removeEventListener(TOOL_RUNTIME_CHANGED_EVENT, refresh);
  }, []);

  useEffect(() => {
    let cancelled = false;
    if (!defaultModel) {
      setCapabilityRows([]);
      setCapabilityError(null);
      return () => {
        cancelled = true;
      };
    }
    setCapabilityLoading(true);
    setCapabilityError(null);
    resolveProviderCapabilityStatus({
      providerId: provider.providerId,
      modelId: defaultModel,
    })
      .then((rows) => {
        if (!cancelled) setCapabilityRows(rows);
      })
      .catch((err) => {
        if (!cancelled) {
          setCapabilityRows([]);
          setCapabilityError(err instanceof Error ? err.message : "Failed to resolve capability status");
        }
      })
      .finally(() => {
        if (!cancelled) setCapabilityLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [provider.providerId, defaultModel, provider.lastValidatedAt, provider.baseURL, provider.runnerTokenHint, toolRuntimeRevision]);
  const catalogSortOptions = availableModelCatalogSortOptions(openRouterCatalog);
  const effectiveCatalogSort = catalogSortOptions.some((option) => option.id === openRouterCatalogSort)
    ? openRouterCatalogSort
    : "name-asc";
  const filteredOpenRouterCatalog = sortModelCatalog(
    openRouterCatalog
      .filter((model) => {
        const query = openRouterCatalogQuery.trim().toLowerCase();
        if (!query) return true;
        const haystack = [
          model.id,
          model.name,
          model.description ?? "",
          model.inputModalities.join(" "),
        ]
          .join(" ")
          .toLowerCase();
        return haystack.includes(query);
      })
      .filter((model) =>
        OPENROUTER_CATALOG_FILTERS.every(
          (filter) => !openRouterCatalogFilters[filter.id] || filter.match(model)
        )
      ),
    effectiveCatalogSort,
  ).slice(0, 40);

  const addOpenRouterModelId = (modelId: string) => {
    setEnabledModelIds((prev) => [...new Set([...prev, modelId])]);
    setModelIdsText((prev) => {
      const next = prev
        .split(/[\n,]/)
        .map((value) => value.trim())
        .filter((value) => value.length > 0);
      if (!next.includes(modelId)) next.push(modelId);
      return next.join("\n");
    });
    if (!defaultModel) setDefaultModel(modelId);
  };

  const loadOpenRouterCatalog = async () => {
    setLoadingOpenRouterCatalog(true);
    setOpenRouterCatalogError(null);
    setMessage(null);
    setCatalogMetadataNote("");
    try {
      // The catalog comes through the model proxy with the saved key, so a typed key or
      // endpoint is saved first (plan §9 "Testing a key").
      if (await saveTypedCredentials()) await onSaved();
      const models = await fetchProviderModelCatalog({ providerId: provider.providerId });
      const enriched = await fetchSupplementalCatalogMetadata(provider.providerId, models);
      const savedMetadata = getUserSettings().discoveredModelMetadata;
      setOpenRouterCatalog(enriched.models.map((model) => applySupplementalCatalogMetadata(model,
        model.supplemental ?? savedMetadata?.[`${provider.providerId}:${model.id}`]?.supplemental)));
      setCatalogMetadataNote(enriched.note);
      setDetailsSync({ loading: false });
    } catch (err) {
      setOpenRouterCatalogError(
        err instanceof Error ? err.message : `Failed to load ${provider.name} models`
      );
    } finally {
      setLoadingOpenRouterCatalog(false);
    }
  };

  const save = async () => {
    setLoading(true);
    setMessage(null);
    try {
      if (baseUrlField && !baseURL.trim()) {
        throw new Error(
          providerDefinition?.baseURLRequiredMessage ??
            "This provider needs its endpoint base URL"
        );
      }
      if (
        modelIdsField &&
        providerDefinition?.modelSource === "user-defined" &&
        parsedModelIds.length === 0
      ) {
        throw new Error("Add at least one model id");
      }
      if (runnerTokenField && !runnerToken.trim() && !provider.runnerTokenHint) {
        throw new Error(
          providerDefinition?.runnerTokenRequiredMessage ??
            "This provider needs the local runner token"
        );
      }
      const nextDefault = selectableModels.some((model) => model.id === defaultModel)
        ? defaultModel
        : selectableModels[0]?.id;
      const enabledSelection = enabledModelIds.filter((id) =>
        selectableModelIds.has(id),
      );
      const defaultForSave = enabledSelection.includes(nextDefault)
        ? nextDefault
        : enabledSelection[0] ?? null;
      Object.values(metadataDrafts).forEach(validateModelMetadataOverrides);
      await saveProviderKey({
        providerId: provider.providerId,
        apiKey: accountBacked ? undefined : apiKey || undefined,
        baseURL: baseUrlField ? baseURL : undefined,
        models: modelIdsField ? parsedModelIds : undefined,
        enabledModelIds: enabledSelection,
        defaultModel: defaultForSave,
        enabled,
      });
      // The key went to the AIBoard home in the request body; the field keeps no copy.
      setApiKey("");
      setRunnerToken("");
      let savedMessage = "Saved successfully";
      const selectedCatalogModels = openRouterCatalog.filter((model) => parsedModelIdSet.has(model.id));
      await persistProviderCatalogModels(provider.providerId, selectedCatalogModels);
      for (const [id, values] of Object.entries(metadataDrafts)) {
        if (parsedModelIdSet.has(id)) await saveModelMetadataOverrides(`${provider.providerId}:${id}`, values);
      }
      const capabilitySyncIds = isOpenRouter
        ? selectableModels.map((model) => model.id)
        : parsedModelIds;
      const missingCatalogIds = capabilitySyncIds.filter((id) => !selectedCatalogModels.some((model) => model.id === id));
      if (hasModelDiscovery && missingCatalogIds.length > 0) {
        try {
          const sync = await refreshProviderModelCapabilities({
            providerId: provider.providerId,
            modelIds: missingCatalogIds,
          });
          if (sync.synced > 0 && sync.missing.length === 0) {
            savedMessage = `Saved successfully. Synced live capabilities for ${sync.synced} model${sync.synced === 1 ? "" : "s"}.`;
          } else if (sync.synced > 0) {
            savedMessage = `Saved successfully. Synced ${sync.synced} model${sync.synced === 1 ? "" : "s"}; ${sync.missing.length} id${sync.missing.length === 1 ? " was" : "s were"} not found in the live catalog.`;
          } else if (sync.missing.length > 0) {
            savedMessage = `Saved successfully, but the live ${provider.name} catalog did not recognize: ${sync.missing.join(", ")}.`;
          }
        } catch (err) {
          savedMessage =
            err instanceof Error
              ? `Saved successfully, but live capability sync failed: ${err.message}`
              : "Saved successfully, but live capability sync failed.";
        }
      }
      await onSaved();
      setMetadataDrafts({});
      setMessage(savedMessage);
    } catch (err) {
      setMessage(err instanceof Error ? err.message : "Save failed");
    } finally {
      setLoading(false);
    }
  };

  /**
   * Saves a typed key or a changed endpoint to the AIBoard home, then clears the
   * key field. The model proxy uses only saved keys, so testing or browsing with
   * typed input saves it first (plan §9 "Testing a key"). Returns whether it saved.
   */
  const saveTypedCredentials = async (): Promise<boolean> => {
    const typedKey = accountBacked ? "" : apiKey.trim();
    const endpointChanged = Boolean(baseUrlField) && baseURL.trim() !== (provider.baseURL ?? "").trim();
    if (!typedKey && !endpointChanged) return false;
    if (baseUrlField && !baseURL.trim()) {
      throw new Error(providerDefinition?.baseURLRequiredMessage ?? "This provider needs its endpoint base URL");
    }
    await saveProviderKey({
      providerId: provider.providerId,
      apiKey: typedKey || undefined,
      baseURL: endpointChanged ? baseURL : undefined,
    });
    setApiKey("");
    return true;
  };

  const testKey = async () => {
    setTesting(true);
    setMessage(null);
    let savedFirst = false;
    try {
      savedFirst = await saveTypedCredentials();
      const data = await validateProvider({
        providerId: provider.providerId,
        modelId: defaultModel,
      });
      setMessage(
        data.valid
          ? `${savedFirst ? "Saved and tested. " : ""}Model test successful${data.usedImage ? " with test image" : ""}: ${data.preview ?? "Response received"}`
          : savedFirst
            ? `Saved, but the test failed, so it is marked not validated: ${data.error ?? "Model test failed"}. Correct the key or remove it.`
            : data.error ?? "Model test failed"
      );
      await onSaved();
    } catch (err) {
      setMessage(err instanceof Error ? err.message : "Validation failed");
      await onSaved();
    } finally {
      setTesting(false);
    }
  };

  const switchSavedChatGptAccount = async () => {
    if (provider.providerId !== "chatgpt") return;
    if (chatgptAccount === "current" || chatgptAccount === "new") return;
    setSwitchingAccount(true);
    setMessage(null);
    setChatgptLoginPrompt(null);
    try {
      const launcherAccount = getLauncherAccountRunnerConnection();
      const runnerBaseURL = (launcherAccount?.baseURL ?? "").trim().replace(/\/$/, "");
      const runnerToken = (launcherAccount?.runnerToken ?? "").trim();
      if (!runnerBaseURL || !runnerToken) {
        throw new Error("Connect AI Board first: run `aiboard` in a project folder and open the link it prints. It starts the account runner for you.");
      }
      const nextStatus = await switchChatGPTAccount(runnerBaseURL, runnerToken, chatgptAccount);
      setChatgptStatus(nextStatus);
      setChatgptStatusError(null);
      setChatgptAccount("current");
      setMessage(`Switched ChatGPT account to ${nextStatus.email ?? nextStatus.accountId ?? chatgptAccount}. Click Test connection to refresh models.`);
    } catch (err) {
      setMessage(err instanceof Error ? err.message : "Could not switch ChatGPT account");
    } finally {
      setSwitchingAccount(false);
    }
  };

  const loginAccountProvider = async () => {
    if (!accountRunner) return;
    setLoggingIn(true);
    setMessage(null);
    setDeviceLoginPrompt(null);
    setChatgptLoginPrompt(null);
    try {
      // The account peer that `aiboard` started, from the launcher's connection (OD-32).
      const launcherAccount = getLauncherAccountRunnerConnection();
      const runnerBaseURL = (launcherAccount?.baseURL ?? "").trim().replace(/\/$/, "");
      const runnerToken = (launcherAccount?.runnerToken ?? "").trim();
      if (!runnerBaseURL || !runnerToken) {
        throw new Error("Connect AI Board first: run `aiboard` in a project folder and open the link it prints. It starts the account runner for you.");
      }
      const beforeStatus = provider.providerId === "chatgpt"
        ? await fetchChatGPTAccountStatus(runnerBaseURL, runnerToken)
        : null;

      const response = await fetch(`${runnerBaseURL}/providers/${accountRunner.path}/login`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-runner-token": runnerToken,
        },
        ...(provider.providerId === "chatgpt" ? { body: JSON.stringify(
          chatgptAccount === "new" ? { newAccount: true } : chatgptAccount === "current" ? {} : { clientId: chatgptAccount }
        ) } : {}),
      });
      const data = (await response.json().catch(() => ({}))) as AccountRunnerLoginResponse;
      if (!response.ok || data.error) {
        throw new Error(data.error ?? `Login failed (${response.status})`);
      }
      const deviceCode = data.deviceCode ?? data.userCode;
      let copied = false;
      if (deviceCode && navigator.clipboard?.writeText) {
        try {
          await navigator.clipboard.writeText(deviceCode);
          copied = true;
        } catch {
          copied = false;
        }
      }
      if (deviceCode) {
        setDeviceLoginPrompt({
          code: deviceCode,
          verificationUrl: data.verificationUrl ?? data.url,
          copied,
        });
      }
      const loginUrl = data.verificationUrl ?? data.url;
      if (provider.providerId === "chatgpt" && loginUrl) {
        setChatgptLoginPrompt({
          url: loginUrl,
          copied: false,
          startedAccountId: beforeStatus?.accountId ?? null,
          startedUpdatedAt: beforeStatus?.updatedAt ?? null,
        });
      }
      if (loginUrl) window.open(loginUrl, "_blank", "noopener,noreferrer");
      setMessage(
        [
          deviceCode
            ? `${copied ? "Copied" : "Use"} GitHub code ${deviceCode}.`
            : data.instructions,
          loginUrl ? "Opened the provider login in a new tab." : null,
          "After approval finishes, click Test connection.",
        ]
          .filter(Boolean)
          .join(" ")
      );
    } catch (err) {
      setMessage(err instanceof Error ? err.message : "Login failed");
    } finally {
      setLoggingIn(false);
    }
  };

  const copyChatGptLoginUrl = async () => {
    if (!chatgptLoginPrompt) return;
    try {
      await navigator.clipboard.writeText(chatgptLoginPrompt.url);
      setChatgptLoginPrompt({ ...chatgptLoginPrompt, copied: true });
      setMessage("Copied ChatGPT sign-in URL. Open it in Chrome or Edge if the popup stalls on Continue.");
    } catch {
      setMessage("Copy failed. Select and copy the sign-in URL below.");
    }
  };

  const copyDeviceCode = async () => {
    if (!deviceLoginPrompt) return;
    try {
      await navigator.clipboard.writeText(deviceLoginPrompt.code);
      setDeviceLoginPrompt({ ...deviceLoginPrompt, copied: true });
      setMessage(`Copied GitHub code ${deviceLoginPrompt.code}. Paste it into the GitHub device page.`);
    } catch {
      setMessage(`Copy failed. Type GitHub code ${deviceLoginPrompt.code} into the GitHub device page.`);
    }
  };

  const handleEnabledChange = async (checked: boolean) => {
    if (!provider.hasKey && !accountBacked) {
      setMessage(
        providerDefinition?.missingCredentialMessage ??
          "Save an API key before enabling this provider"
      );
      return;
    }
    if (runnerTokenField && !provider.runnerTokenHint) {
      setMessage(
        providerDefinition?.runnerTokenRequiredMessage ??
          "Save the local runner token before enabling this provider"
      );
      return;
    }

    const previousEnabled = enabled;
    setEnabled(checked);
    onDraftChange?.(provider.providerId, { enabled: checked });
    setToggling(true);
    setMessage(null);

    try {
      await saveProviderKey({
        providerId: provider.providerId,
        defaultModel,
        enabled: checked,
      });
      setMessage(checked ? "Provider enabled" : "Provider disabled");
      await onSaved();
    } catch (err) {
      setEnabled(previousEnabled);
      onDraftChange?.(provider.providerId, { enabled: previousEnabled });
      setMessage(err instanceof Error ? err.message : "Failed to update provider");
    } finally {
      setToggling(false);
    }
  };

  const validationLabel = provider.lastValidationSucceeded == null
    ? "Not tested"
    : provider.lastValidationSucceeded
      ? "Connection verified"
      : "Last test failed";

  const validationVariant = provider.lastValidationSucceeded == null
    ? "secondary"
    : provider.lastValidationSucceeded
      ? "success"
      : "destructive";
  const runtimeBehavior = getModelRuntimeBehavior(
    `${provider.providerId}:${defaultModel}`
  );
  const keyLabel =
    accountRunner?.tokenLabel ?? providerDefinition?.credentialLabel ?? "API Key";
  const keyPlaceholder = provider.hasKey
    ? providerDefinition?.savedCredentialPlaceholder ??
      "Leave blank to keep existing key"
    : providerDefinition?.credentialPlaceholder ?? "Enter API key";
  const runnerTokenPlaceholder = provider.runnerTokenHint
    ? "Leave blank to keep existing local runner token"
    : runnerTokenField?.placeholder ?? "Paste local runner token";

  return (
    <div className="space-y-4 rounded-lg border p-4">
      <div className="flex items-center justify-between">
        <div>
          <h3 className="font-semibold">{provider.name}</h3>
          {provider.hasKey && provider.keyHint && !accountBacked && (
            <p className="text-xs text-muted-foreground">
              Saved key: {provider.keyHint}
            </p>
          )}
          {provider.runnerTokenHint && (
            <p className="text-xs text-muted-foreground">
              Saved runner token: {provider.runnerTokenHint}
            </p>
          )}
        </div>
        <div className="flex items-center gap-2">
          <Label htmlFor={`enabled-${provider.providerId}`}>Enabled</Label>
          <Switch
            id={`enabled-${provider.providerId}`}
            checked={enabled}
            disabled={toggling || loading || testing || loggingIn}
            onCheckedChange={handleEnabledChange}
          />
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <Badge variant={validationVariant}>{validationLabel}</Badge>
        {provider.lastValidatedAt && (
          <span>Last checked {new Date(provider.lastValidatedAt).toLocaleString()}</span>
        )}
      </div>

      {baseUrlField && (
        <div className="space-y-2">
          <Label htmlFor={`baseurl-${provider.providerId}`}>{baseUrlField.label}</Label>
          <Input
            id={`baseurl-${provider.providerId}`}
            placeholder={baseUrlField.placeholder}
            value={baseURL}
            onChange={(e) => setBaseURL(e.target.value)}
            onKeyDown={(event) =>
              acceptSuggestionFromKey(
                event,
                baseURL,
                baseUrlField.suggestedValue,
                setBaseURL,
              )
            }
          />
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
            <span>{baseUrlField.hint}</span>
            {suggestionAtEnd(baseURL, baseUrlField.suggestedValue) && (
              <>
                <Button
                  type="button"
                  variant="link"
                  size="sm"
                  className="h-auto p-0 text-xs"
                  onClick={() => setBaseURL(suggestionAtEnd(baseURL, baseUrlField.suggestedValue) ?? baseURL)}
                >
                  Use suggestion
                </Button>
                <span aria-hidden="true">· → or Tab</span>
              </>
            )}
          </div>
        </div>
      )}

      {!accountBacked && (
        <div className="space-y-2">
          <Label htmlFor={`key-${provider.providerId}`}>{keyLabel}</Label>
          <Input
            id={`key-${provider.providerId}`}
            type="password"
            autoComplete="off"
            placeholder={keyPlaceholder}
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
          />
          <p className="text-xs text-muted-foreground">
            Saved to your AIBoard home through AI Board; this page keeps only the hint. Test saves the key first.
          </p>
        </div>
      )}

      {runnerTokenField && (
        <div className="space-y-2">
          <Label htmlFor={`runner-token-${provider.providerId}`}>
            {runnerTokenField.label}
          </Label>
          <Input
            id={`runner-token-${provider.providerId}`}
            type="password"
            placeholder={runnerTokenPlaceholder}
            value={runnerToken}
            onChange={(e) => setRunnerToken(e.target.value)}
          />
          <p className="text-xs text-muted-foreground">{runnerTokenField.hint}</p>
        </div>
      )}

      {accountRunner && (
        <div className="rounded-md border bg-muted/30 p-3 text-sm text-muted-foreground">
          <p className="font-medium text-foreground">Account runner and login</p>
          <p className="mt-1">{accountRunner.setupHint}</p>
          {provider.providerId === "chatgpt" && (
            <div className="mt-3 space-y-2">
              {chatgptStatusError && <p className="text-xs text-destructive">{chatgptStatusError}</p>}
              {chatgptStatus?.requiresSignIn && <p className="text-xs">{chatgptStatus.message}</p>}
              {chatgptStatus?.connected && <p className="text-xs">Connected ChatGPT account: {chatgptStatus.email ?? chatgptStatus.accountId}</p>}
              <Label htmlFor="chatgpt-account">ChatGPT account</Label>
              <Select value={chatgptAccount} onValueChange={setChatgptAccount}>
                <SelectTrigger id="chatgpt-account"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="current">Continue with current account</SelectItem>
                  {(chatgptStatus?.accounts ?? []).map((account) => (
                    <SelectItem key={account.clientId} value={account.clientId}>{account.email ?? "Saved account"} · {account.clientId}{account.active ? " (active)" : ""}</SelectItem>
                  ))}
                  <SelectItem value="new">Add another account or workspace</SelectItem>
                </SelectContent>
              </Select>
              <a className="inline-block text-xs text-primary underline" href="https://chatgpt.com/settings/usage" target="_blank" rel="noreferrer">Manage ChatGPT plan usage</a>
            </div>
          )}
          <p className="mt-2 whitespace-pre-line rounded bg-background/70 px-2 py-1 font-mono text-xs">
            {accountRunner.command}
          </p>
          <p className="mt-1 text-xs">
            New to aiboard? See the <a className="text-primary underline" href="/runner-guide">Runner guide</a> for the one-line install.
          </p>
          <p className="mt-3 text-xs">{accountRunner.standaloneHint}</p>
          <p className="mt-1 whitespace-pre-line rounded bg-background/70 px-2 py-1 font-mono text-xs">
            {accountRunner.standaloneCommand}
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            <a
              href={accountRunner.downloadHref}
              download
              className="inline-flex h-10 items-center justify-center rounded-md border border-input bg-background px-4 py-2 text-sm font-medium text-foreground shadow-sm transition-colors hover:bg-accent hover:text-accent-foreground"
            >
              Download standalone account runner v{ACCOUNT_RUNNER_VERSION} (ZIP)
            </a>
            <Button
              type="button"
              variant="secondary"
              onClick={loginAccountProvider}
              disabled={loggingIn || switchingAccount || loading || testing}
            >
              {loggingIn ? "Starting login..." : accountRunner.loginLabel}
            </Button>
            {provider.providerId === "chatgpt" &&
              chatgptAccount !== "current" &&
              chatgptAccount !== "new" &&
              chatgptAccount !== chatgptStatus?.accountId && (
                <Button
                  type="button"
                  variant="outline"
                  onClick={switchSavedChatGptAccount}
                  disabled={switchingAccount || loggingIn || loading || testing}
                >
                  {switchingAccount ? "Switching account..." : "Switch account"}
                </Button>
              )}
          </div>
          {chatgptLoginPrompt && (
            <div className="mt-3 space-y-2 rounded-md border bg-background/80 p-3 text-foreground">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-xs font-medium text-muted-foreground">
                  ChatGPT sign-in link (waiting for callback...)
                </p>
                <Button type="button" variant="outline" size="sm" onClick={copyChatGptLoginUrl}>
                  <Copy className="h-4 w-4" aria-hidden="true" />
                  {chatgptLoginPrompt.copied ? "Copied" : "Copy sign-in link"}
                </Button>
              </div>
              <p className="text-xs text-muted-foreground">
                If the OpenAI consent page stalls on Continue in an embedded browser popup, copy this link and open it in Chrome or Edge.
              </p>
              <Input
                readOnly
                value={chatgptLoginPrompt.url}
                aria-label="ChatGPT sign-in URL"
                className="font-mono text-xs"
                onFocus={(event) => event.currentTarget.select()}
              />
            </div>
          )}
          {deviceLoginPrompt && (
            <div className="mt-3 flex flex-wrap items-center gap-3 rounded-md border bg-background/80 p-3 text-foreground">
              <div>
                <p className="text-xs font-medium text-muted-foreground">GitHub device code</p>
                <p className="font-mono text-lg font-semibold tracking-normal">{deviceLoginPrompt.code}</p>
                <p className="text-xs text-muted-foreground">
                  Paste this code into the GitHub device page{deviceLoginPrompt.verificationUrl ? ` at ${deviceLoginPrompt.verificationUrl}` : ""}.
                </p>
              </div>
              <Button type="button" variant="outline" size="sm" onClick={copyDeviceCode}>
                <Copy className="h-4 w-4" aria-hidden="true" />
                {deviceLoginPrompt.copied ? "Copied" : "Copy"}
              </Button>
            </div>
          )}
        </div>
      )}

      {runnerDownload && !accountRunner && (
        <div className="rounded-md border bg-muted/30 p-3 text-sm text-muted-foreground">
          <p className="font-medium text-foreground">Account runner</p>
          <p className="mt-1">{runnerDownload.hint}</p>
          <p className="mt-2 whitespace-pre-line rounded bg-background/70 px-2 py-1 font-mono text-xs">
            {runnerDownload.command}
          </p>
          <p className="mt-1 text-xs">
            New to aiboard? See the <a className="text-primary underline" href="/runner-guide">Runner guide</a> for the one-line install.
          </p>
          <p className="mt-3 text-xs">{runnerDownload.standaloneHint}</p>
          <p className="mt-1 whitespace-pre-line rounded bg-background/70 px-2 py-1 font-mono text-xs">
            {runnerDownload.standaloneCommand}
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            <a
              href={runnerDownload.downloadHref}
              download
              className="inline-flex h-10 items-center justify-center rounded-md border border-input bg-background px-4 py-2 text-sm font-medium text-foreground shadow-sm transition-colors hover:bg-accent hover:text-accent-foreground"
            >
              Download standalone account runner v{ACCOUNT_RUNNER_VERSION} (ZIP)
            </a>
          </div>
        </div>
      )}

      {modelIdsField && (
        <div className="space-y-2">
          <Label htmlFor={`models-${provider.providerId}`}>{modelIdsField.label}</Label>
          <Textarea
            id={`models-${provider.providerId}`}
            rows={3}
            placeholder={modelIdsField.placeholder}
            value={modelIdsText}
            onChange={(e) => setModelIdsText(e.target.value)}
            onKeyDown={(event) =>
              acceptSuggestionFromKey(
                event,
                modelIdsText,
                modelIdsField.suggestedValue,
                setModelIdsText,
                true,
              )
            }
          />
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
            <span>{modelIdsField.hint}</span>
            {suggestionAtEnd(modelIdsText, modelIdsField.suggestedValue, true) && (
              <>
                <Button
                  type="button"
                  variant="link"
                  size="sm"
                  className="h-auto p-0 text-xs"
                  onClick={() =>
                    setModelIdsText(
                      suggestionAtEnd(modelIdsText, modelIdsField.suggestedValue, true) ?? modelIdsText,
                    )
                  }
                >
                  Use suggestion
                </Button>
                <span aria-hidden="true">· → or Tab</span>
              </>
            )}
          </div>
          {hasModelDiscovery && (
            <div className="rounded-md border bg-muted/20 p-3">
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={loadOpenRouterCatalog}
                  disabled={loadingOpenRouterCatalog}
                >
                  {loadingOpenRouterCatalog
                    ? "Loading catalog..."
                    : openRouterCatalog.length > 0
                      ? `Refresh ${provider.name} catalog`
                      : `Browse ${provider.name} models`}
                </Button>
                {openRouterCatalog.length > 0 && (
                  <span className="text-xs text-muted-foreground">
                    {provider.providerId === "chatgpt"
                      ? `${openRouterCatalog.length.toLocaleString()} models listed by your connected ChatGPT account.`
                      : `${openRouterCatalog.length.toLocaleString()} models available from the live ${provider.name} catalog.`}
                  </span>
                )}
              </div>
              {openRouterCatalogError && (
                <p className="mt-2 text-xs text-destructive">{openRouterCatalogError}</p>
              )}
              {catalogMetadataNote && <p className="mt-2 text-xs text-muted-foreground">{catalogMetadataNote}</p>}
              {openRouterCatalog.length > 0 && (
                <div className="mt-3 space-y-3">
                  <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_12rem]">
                    <div className="space-y-1">
                      <Label htmlFor={`openrouter-search-${provider.providerId}`}>Filter live catalog</Label>
                      <Input
                        id={`openrouter-search-${provider.providerId}`}
                        value={openRouterCatalogQuery}
                        onChange={(e) => setOpenRouterCatalogQuery(e.target.value)}
                        placeholder="Search by model id, name, or modality"
                      />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor={`model-catalog-sort-${provider.providerId}`}>Sort catalogue</Label>
                      <Select
                        value={effectiveCatalogSort}
                        onValueChange={(value) => setOpenRouterCatalogSort(value as ModelCatalogSortId)}
                      >
                        <SelectTrigger id={`model-catalog-sort-${provider.providerId}`}>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {catalogSortOptions.map((option) => (
                            <SelectItem key={option.id} value={option.id}>
                              {option.label}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                  </div>
                  {isOpenRouter && (
                    <div className="flex flex-wrap gap-2">
                      {OPENROUTER_CATALOG_FILTERS.map((filter) => {
                        const active = openRouterCatalogFilters[filter.id];
                        return (
                          <Button
                            key={filter.id}
                            type="button"
                            size="sm"
                            variant={active ? "default" : "outline"}
                            onClick={() =>
                              setOpenRouterCatalogFilters((prev) => ({
                                ...prev,
                                [filter.id]: !prev[filter.id],
                              }))
                            }
                          >
                            {filter.label}
                          </Button>
                        );
                      })}
                    </div>
                  )}
                  <div className="max-h-80 space-y-2 overflow-auto pr-1">
                    {filteredOpenRouterCatalog.map((model) => {
                      const isBuiltIn = builtInModelIds.has(model.id);
                      const isAdded = parsedModelIdSet.has(model.id);
                      const modalityBadges = [
                        model.text === true ? "text" : null,
                        model.supportsImageInput ? "image" : null,
                        model.supportsDocumentInput ? "file" : null,
                        model.supportsAudioInput ? "audio" : null,
                        model.supportsVideoInput ? "video" : null,
                      ].filter((value): value is string => value !== null);
                      return (
                        <div
                          key={model.id}
                          className="rounded-md border bg-background p-3"
                        >
                          <div className="flex items-start justify-between gap-3">
                            <div className="min-w-0 flex-1">
                              <p className="truncate font-medium">{model.name}</p>
                              <p className="truncate font-mono text-xs text-muted-foreground">
                                {model.id}
                              </p>
                              {model.description && (
                                <p className="mt-1 line-clamp-2 text-xs text-muted-foreground">
                                  {model.description}
                                </p>
                              )}
                              {(model.createdAtMs !== undefined || model.inputUsdPer1M !== undefined || model.outputUsdPer1M !== undefined) && (
                                <p className="mt-1 text-xs text-muted-foreground">
                                  {model.createdAtMs !== undefined ? `Released ${new Date(model.createdAtMs).toLocaleDateString()}` : ""}
                                  {model.createdAtMs !== undefined && (model.inputUsdPer1M !== undefined || model.outputUsdPer1M !== undefined) ? " · " : ""}
                                  {model.inputUsdPer1M !== undefined ? `$${model.inputUsdPer1M.toLocaleString(undefined, { maximumFractionDigits: 6 })}/1M input` : ""}
                                  {model.inputUsdPer1M !== undefined && model.outputUsdPer1M !== undefined ? " · " : ""}
                                  {model.outputUsdPer1M !== undefined ? `$${model.outputUsdPer1M.toLocaleString(undefined, { maximumFractionDigits: 6 })}/1M output` : ""}
                                </p>
                              )}
                              <div className="mt-2 flex flex-wrap gap-1">
                                {modalityBadges.length > 0 ? (
                                  modalityBadges.map((modality) => (
                                    <Badge key={modality} variant="secondary">
                                      {modality}
                                    </Badge>
                                  ))
                                ) : (
                                  <Badge variant="secondary">Input types not reported</Badge>
                                )}
                                {model.supportsStructuredOutputs && (
                                  <Badge variant="secondary">structured output</Badge>
                                )}
                                {model.supportsReasoningEffort && (
                                  <Badge variant="secondary">reasoning effort</Badge>
                                )}
                              </div>
                              <p className="mt-2 text-xs text-muted-foreground">Context: {model.contextWindowTokens?.toLocaleString() ?? "Not reported"} · Max output: {model.maxOutputTokens?.toLocaleString() ?? "Not reported"}</p>
                              {model.supplemental && <p className="mt-1 text-xs text-muted-foreground">Includes Models.dev references for missing details; review sources after adding.</p>}
                              {missingModelMetadata(model).length > 0 && <p className="mt-1 text-xs text-muted-foreground">Some model details are not reported. Add this model to review and optionally fill them in.</p>}
                            </div>
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              disabled={isBuiltIn || isAdded}
                              onClick={() => addOpenRouterModelId(model.id)}
                            >
                              {isBuiltIn ? "Built in" : isAdded ? "Added" : "Add"}
                            </Button>
                          </div>
                        </div>
                      );
                    })}
                    {filteredOpenRouterCatalog.length === 0 && (
                      <p className="text-xs text-muted-foreground">
                        No {provider.name} models matched that filter.
                      </p>
                    )}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      <div className="space-y-2">
        <Label>Default model</Label>
        <Select value={defaultModel} onValueChange={setDefaultModel}>
          <SelectTrigger>
            <SelectValue placeholder={selectableModels.length ? undefined : "Browse the catalog and add a model"} />
          </SelectTrigger>
          <SelectContent>
            {selectableModels.map((m) => (
              <SelectItem key={m.id} value={m.id}>
                {m.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <div className="space-y-2 rounded-md border bg-muted/20 p-3">
          <div className="flex items-center justify-between gap-2">
            <p className="text-sm font-medium">Enabled models</p>
            <div className="flex gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() =>
                  setEnabledModelIds(selectableModels.map((model) => model.id))
                }
              >
                Enable all
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => setEnabledModelIds([])}
              >
                Disable all
              </Button>
            </div>
          </div>
          <p className="text-xs text-muted-foreground">
            Only enabled models appear in selectors across the app for this provider.
          </p>
          {detailsSync.loading && <p className="text-xs text-muted-foreground">Checking saved model details against the live catalog…</p>}
          {detailsSync.error && <p className="text-xs text-destructive">{detailsSync.error}</p>}
          <div className="max-h-[48rem] space-y-2 overflow-auto pr-1">
            {selectableModels.map((model) => {
              const checked = enabledModelIds.includes(model.id);
              return (
                <div
                  key={model.id}
                  className="rounded-md border bg-background px-2 py-1.5 text-sm"
                  role="group"
                  aria-label={`${model.name} settings`}
                >
                  <div className="flex items-center justify-between gap-3">
                  <span className="min-w-0 truncate">{model.name}</span>
                  <div className="flex items-center gap-2">
                  <Switch
                    checked={checked}
                    aria-label={`Enable ${model.name}`}
                    onCheckedChange={(value) =>
                      setEnabledModelIds((prev) =>
                        value
                          ? [...new Set([...prev, model.id])]
                          : prev.filter((id) => id !== model.id)
                      )
                    }
                  />
                  {hasModelDiscovery && <Button type="button" size="sm" variant="ghost" aria-label={`Remove ${model.name}`} onClick={() => {
                    const remaining = parsedModelIds.filter((id) => id !== model.id);
                    setModelIdsText(remaining.join("\n"));
                    if (defaultModel === model.id) setDefaultModel(remaining[0] ?? "");
                    setMetadataDrafts((prev) => { const next = { ...prev }; delete next[model.id]; return next; });
                  }}>Remove</Button>}
                  </div>
                  </div>
                  {hasModelDiscovery && (() => {
                    const saved = getUserSettings().discoveredModelMetadata?.[`${provider.providerId}:${model.id}`];
                    const live = openRouterCatalog.find((entry) => entry.id === model.id);
                    const metadata = live ? discoveryMetadataFromCatalogModel(live, "provider-models", new Date().toISOString()) : saved;
                    const overrides = metadataDrafts[model.id] ?? getModelMetadataOverrides(`${provider.providerId}:${model.id}`);
                    return <ModelMetadataEditor modelId={`${provider.providerId}:${model.id}`} metadata={metadata} overrides={overrides}
                      onChange={(values) => setMetadataDrafts((prev) => ({ ...prev, [model.id]: values }))} />;
                  })()}
                  <ProviderModelOptions providerId={provider.providerId} modelId={model.id} catalogBacked={hasModelDiscovery} onSaved={onSaved} />
                </div>
              );
            })}
          </div>
          {selectableModels.length === 0 && <p className="text-xs text-muted-foreground">No models added. Browse the provider catalog above to choose models.</p>}
        </div>
        <ProviderCapabilityTable
          rows={capabilityRows}
          loading={capabilityLoading}
          error={capabilityError}
        />
        <div className="rounded-md border bg-muted/30 p-3 text-sm">
          <p className="font-medium">Runtime behavior</p>
          <p className="mt-1 text-muted-foreground">{runtimeBehavior.temperatureLabel}</p>
          <p className="text-xs text-muted-foreground">{runtimeBehavior.temperatureNote}</p>
          <p className="mt-2 text-muted-foreground">{runtimeBehavior.promptCachingLabel}</p>
          <p className="text-xs text-muted-foreground">{runtimeBehavior.promptCachingNote}</p>
          {runtimeBehavior.concurrencyNote && (
            <>
              <p className="mt-2 text-muted-foreground">Concurrency</p>
              <p className="text-xs text-muted-foreground">
                {runtimeBehavior.concurrencyNote}
              </p>
            </>
          )}
        </div>
      </div>

      <div className="flex gap-2">
        <Button type="button" onClick={save} disabled={loading}>
          {loading ? "Saving..." : "Save"}
        </Button>
        <Button type="button" variant="outline" onClick={testKey} disabled={testing}>
          {testing ? "Testing..." : "Test connection"}
        </Button>
      </div>

      {message && (
        <p className="text-sm text-muted-foreground">{message}</p>
      )}
    </div>
  );
}
