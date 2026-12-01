"use client";

import { useEffect, useMemo, useState } from "react";
import { RunnerSetup, type RunnerSelection } from "@/components/RunnerSetup";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { OpenAIFileSearchSettings, ToolRuntimeSettings } from "@/lib/db/schema";
import {
  getLauncherConnection,
  onLauncherSessionChange,
} from "@/lib/client/local-runner-handoff";
import { isInitialized } from "@/lib/client/store";
import {
  notifyToolRuntimeChanged,
  saveOpenAIFileSearch,
  saveToolRuntimeRunner,
} from "@/lib/client/tool-runtime";

export function ToolRuntimeSettingsPanel({
  settings,
  onChanged,
  onOpenExtensions,
}: {
  settings?: ToolRuntimeSettings;
  onChanged?: () => void;
  onOpenExtensions: () => void;
}) {
  const initialRunner = useMemo(() => settings?.runner ?? null, [settings?.runner]);
  const fileSearchEnabledSetting = settings?.openaiFileSearch?.enabled ?? false;
  const vectorStoreIdsSetting = (settings?.openaiFileSearch?.vectorStoreIds ?? []).join(", ");
  const [fileSearchEnabled, setFileSearchEnabled] = useState(fileSearchEnabledSetting);
  const [vectorStoreIds, setVectorStoreIds] = useState(vectorStoreIdsSetting);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    setFileSearchEnabled(fileSearchEnabledSetting);
    setVectorStoreIds(vectorStoreIdsSetting);
  }, [fileSearchEnabledSetting, vectorStoreIdsSetting]);

  const [launcher, setLauncher] = useState(() => getLauncherConnection());
  useEffect(() => {
    const sync = () => {
      const next = getLauncherConnection();
      setLauncher((prev) =>
        prev?.url === next?.url && prev?.token === next?.token ? prev : next
      );
    };
    sync();
    return onLauncherSessionChange(sync);
  }, []);
  const persistRunner = (selection: RunnerSelection | null) => {
    // Launcher session tokens are tab-scoped and must never be persisted (as in ProjectAccessSetup).
    if (selection?.source === "launcher") return;
    if (launcher && selection === null && !getLauncherConnection()) {
      // The `aiboard` session was disconnected (the manual Disconnect also sends null, but leaves the session):
      // a Runner saved in this browser stays saved, as in ProjectAccessSetup. The picker starts again from it, and
      // the cards that followed the session (Browser for Builds) read their Runner again.
      setLauncher(null);
      notifyToolRuntimeChanged();
      return;
    }
    if (!isInitialized()) return;
    saveToolRuntimeRunner(selection);
    onChanged?.();
  };

  const [fileSearchError, setFileSearchError] = useState<string | null>(null);
  const saveFileSearch = async () => {
    const ids = [...new Set(vectorStoreIds.split(/[\s,]+/).map((id) => id.trim()).filter(Boolean))];
    const config: OpenAIFileSearchSettings | null = ids.length > 0
      ? { enabled: fileSearchEnabled, vectorStoreIds: ids }
      : null;
    setFileSearchError(null);
    try {
      await saveOpenAIFileSearch(config);
      setSaved(true);
      setTimeout(() => setSaved(false), 1500);
    } catch (error) {
      // A failed save reverts the form to what the home holds.
      setFileSearchEnabled(fileSearchEnabledSetting);
      setVectorStoreIds(vectorStoreIdsSetting);
      setFileSearchError(error instanceof Error ? error.message : "Could not save file search");
    }
    onChanged?.();
  };


  return (
    <div className="space-y-6">
      <p className="text-sm text-muted-foreground">
        Manage skills, MCP servers and plugins in <button type="button" className="underline" onClick={onOpenExtensions}>Extensions</button>.
      </p>
      <Card>
        <CardHeader>
          <CardTitle>Local tool runtime</CardTitle>
          <CardDescription>
            Connect Runner V2 for Build sessions and Runner-hosted extensions. A healthy saved connection is also used for provider capability readiness.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <RunnerSetup key={launcher ? "launcher" : "saved"} initialSelection={initialRunner} onChange={persistRunner} />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>OpenAI File Search</CardTitle>
          <CardDescription>
            Configure one or more existing OpenAI vector-store IDs. When enabled, AI Board offers File Search only to OpenAI Responses calls and passes these IDs as vector_store_ids.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={fileSearchEnabled}
              onChange={(event) => setFileSearchEnabled(event.target.checked)}
            />
            Offer File Search to supported OpenAI models
          </label>
          <div className="space-y-1.5">
            <Label htmlFor="tool-openai-vector-stores">Vector store IDs</Label>
            <Input
              id="tool-openai-vector-stores"
              value={vectorStoreIds}
              onChange={(event) => setVectorStoreIds(event.target.value)}
              placeholder="vs_abc123, vs_def456"
            />
            <p className="text-xs text-muted-foreground">
              Separate multiple IDs with commas or spaces. Create/upload content to the vector store in OpenAI first, then paste the resulting ID here.
            </p>
          </div>
          <Button type="button" onClick={() => void saveFileSearch()}>{saved ? "Saved" : "Save File Search"}</Button>
          {fileSearchError && <p className="text-sm text-destructive" role="alert">{fileSearchError}</p>}
        </CardContent>
      </Card>
    </div>
  );
}
