"use client";

import { useEffect, useMemo, useState } from "react";
import { AlertTriangle, Save, Settings2 } from "lucide-react";
import { DetailControl } from "@/components/DetailControl";
import { EffortSlider } from "@/components/EffortSlider";
import { BuildRunPolicyControl } from "@/components/BuildRunPolicyControl";
import { ModelSelector } from "@/components/ModelSelector";
import { ReasoningControl } from "@/components/ReasoningControl";
import { BuildCrewPicker } from "@/components/build/BuildCrewPicker";
import { useCliWorkerCrewOptions } from "@/lib/client/use-cli-worker-checks";
import {
  buildCrewCliAccess,
  buildCrewCliRefusal,
  buildCrewFromDiscussion,
  buildCrewModelIds,
  defaultReviewerModelId,
  type BuildCrew,
  type BuildCrewMember,
} from "@/lib/client/build-crew";
import { cliCrewAvailabilityRefusal } from "@/lib/client/cli-workers";
import { RunnerSetup, type RunnerSelection } from "@/components/RunnerSetup";
import {
  discussionNeedsLauncherReconnect,
  resolveRunnerConnection,
} from "@/lib/client/local-runner-handoff";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import type { AttachmentSummary } from "@/lib/attachments/types";
import { getRequiredCapabilityTypes } from "@/lib/attachments/classify";
import type {
  BuildRunPolicy,
  BuildSkillMode,
  Discussion,
  EffortLevel,
  ReasoningEffort,
  Verbosity,
} from "@/lib/db/schema";
import type { ModelInfo } from "@/lib/providers/base";
import { formatModelChoiceLabel } from "@/lib/providers/catalog";
import { formatContextWindowTokens } from "@/lib/providers/model-context";
import { supportsInputTypes } from "@/lib/providers/capabilities";
import { getModeLabel } from "@/lib/orchestrator/config";
import {
  hasEnoughParticipatingModels,
  participatingModelRequirementMessage,
} from "@/lib/client/api";
import {
  participantRequiredInputTypesForMode,
  selectParticipantModelIdsByInputSupport,
} from "@/lib/client/build-capabilities";
import {
  DEFAULT_BUILD_BUDGET_USD,
  DEFAULT_BUILD_ALWAYS_REQUIRE_INDEPENDENT_VERIFIER,
  DEFAULT_BUILD_RUN_POLICY,
  DEFAULT_BUILD_SKILL_MODE,
  DEFAULT_BUILD_TIME_LIMIT_MINUTES,
} from "@/lib/orchestrator/build-policy";

export interface DiscussionSessionSettingsValue {
  effort: EffortLevel;
  modelIds: string[];
  judgeModelId: string | null;
  reviewerModelId?: string | null;
  buildReviewerReasoningEffort?: ReasoningEffort | null;
  buildFallbackReviewers?: BuildCrewMember[];
  buildArchitectReasoningEffort?: ReasoningEffort | null;
  buildWorkers?: BuildCrewMember[];
  verbosity: Verbosity;
  styleNote: string;
  reasoningEffort: ReasoningEffort;
  buildRunPolicy?: BuildRunPolicy;
  buildSkillMode?: BuildSkillMode;
  buildBudgetUsd?: number;
  buildTimeLimitMinutes?: number;
  buildAlwaysRequireIndependentVerifier?: boolean;
  buildEvidenceGatedPlanning?: boolean;
  buildAnswerReview?: boolean;
  buildSpecCopy?: boolean;
  buildHandoffFiles?: "commit" | "export_only";
}

interface DiscussionSessionSettingsProps {
  discussion: Discussion;
  enabledModels: Array<ModelInfo & { fullId: string }>;
  attachments: AttachmentSummary[];
  canEdit: boolean;
  busy?: boolean;
  onSave: (value: DiscussionSessionSettingsValue) => boolean;
  onRunnerChange: (selection: RunnerSelection | null) => void;
  /** The Runner run's own access when the Build has one (fixed at its creation); a CLI crew is checked against it. */
  runPermissionProfile?: "guarded" | "project" | "full" | null;
}

function parseModelIds(discussion: Discussion): string[] {
  try {
    return JSON.parse(discussion.modelIds) as string[];
  } catch {
    return [];
  }
}

/**
 * A session saved without an explicit Reviewer shows the model the runner preferred for it: the first
 * non-Architect participant, which also stays a worker.
 */
function initialCrew(discussion: Discussion): BuildCrew | null {
  const crew = buildCrewFromDiscussion(discussion);
  if (!crew || crew.reviewer) return crew;
  const reviewer = defaultReviewerModelId(crew.architect.modelId, [
    ...crew.workers.map((worker) => worker.modelId),
    crew.architect.modelId,
  ]);
  return reviewer
    ? {
        ...crew,
        reviewer: { modelId: reviewer, reasoningEffort: discussion.reasoningEffort ?? "default" },
      }
    : crew;
}

export function DiscussionSessionSettings({
  discussion,
  enabledModels,
  attachments,
  canEdit,
  busy = false,
  onSave,
  onRunnerChange,
  runPermissionProfile = null,
}: DiscussionSessionSettingsProps) {
  const [effort, setEffort] = useState<EffortLevel>(discussion.effort);
  const [selectedModels, setSelectedModels] = useState<string[]>(
    parseModelIds(discussion)
  );
  const [judgeModelId, setJudgeModelId] = useState(
    discussion.judgeModelId ?? ""
  );
  const [verbosity, setVerbosity] = useState<Verbosity>(
    discussion.verbosity ?? "balanced"
  );
  const [styleNote, setStyleNote] = useState(discussion.styleNote ?? "");
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort>(
    discussion.reasoningEffort ?? "default"
  );
  const [planningOptions, setPlanningOptions] = useState({
    answerReview: discussion.buildAnswerReview ?? false,
    evidenceGatedPlanning: discussion.buildEvidenceGatedPlanning ?? false,
    specCopy: discussion.buildSpecCopy ?? true,
    handoffFiles: discussion.buildHandoffFiles ?? "commit" as "commit" | "export_only",
  });
  const [buildRunPolicy, setBuildRunPolicy] = useState<BuildRunPolicy>(
    discussion.buildRunPolicy ?? DEFAULT_BUILD_RUN_POLICY
  );
  const [buildSkillMode, setBuildSkillMode] = useState<BuildSkillMode>(
    discussion.buildSkillMode ?? DEFAULT_BUILD_SKILL_MODE
  );
  const [buildBudgetUsd, setBuildBudgetUsd] = useState(
    discussion.buildBudgetUsd ?? DEFAULT_BUILD_BUDGET_USD
  );
  const [buildTimeLimitMinutes, setBuildTimeLimitMinutes] = useState(
    discussion.buildTimeLimitMinutes ?? DEFAULT_BUILD_TIME_LIMIT_MINUTES
  );
  const [buildAlwaysRequireIndependentVerifier, setBuildAlwaysRequireIndependentVerifier] =
    useState(
      discussion.buildAlwaysRequireIndependentVerifier ??
        DEFAULT_BUILD_ALWAYS_REQUIRE_INDEPENDENT_VERIFIER
    );
  const [crew, setCrew] = useState<BuildCrew | null>(() =>
    discussion.mode === "build" ? initialCrew(discussion) : null
  );
  const [message, setMessage] = useState<string | null>(null);

  const discussionConfigKey = JSON.stringify([
    discussion.id,
    discussion.mode,
    discussion.effort,
    discussion.modelIds,
    discussion.judgeModelId ?? null,
    discussion.reviewerModelId ?? null,
    discussion.buildArchitectReasoningEffort ?? null,
    discussion.buildReviewerReasoningEffort ?? null,
    discussion.buildFallbackReviewers ?? null,
    discussion.buildWorkers ?? null,
    discussion.verbosity ?? "balanced",
    discussion.styleNote ?? "",
    discussion.reasoningEffort ?? "default",
    discussion.buildAnswerReview ?? false,
    discussion.buildEvidenceGatedPlanning ?? false,
    discussion.buildSpecCopy ?? true,
    discussion.buildHandoffFiles ?? "commit",
    discussion.buildRunPolicy ?? DEFAULT_BUILD_RUN_POLICY,
    discussion.buildSkillMode ?? DEFAULT_BUILD_SKILL_MODE,
    discussion.buildBudgetUsd ?? DEFAULT_BUILD_BUDGET_USD,
    discussion.buildTimeLimitMinutes ?? DEFAULT_BUILD_TIME_LIMIT_MINUTES,
    discussion.buildAlwaysRequireIndependentVerifier ??
      DEFAULT_BUILD_ALWAYS_REQUIRE_INDEPENDENT_VERIFIER,
  ]);

  useEffect(() => {
    setCrew(discussion.mode === "build" ? initialCrew(discussion) : null);
    setEffort(discussion.effort);
    setSelectedModels(parseModelIds(discussion));
    setJudgeModelId(discussion.judgeModelId ?? "");
    setVerbosity(discussion.verbosity ?? "balanced");
    setStyleNote(discussion.styleNote ?? "");
    setReasoningEffort(discussion.reasoningEffort ?? "default");
    setPlanningOptions({ answerReview: discussion.buildAnswerReview ?? false, evidenceGatedPlanning: discussion.buildEvidenceGatedPlanning ?? false, specCopy: discussion.buildSpecCopy ?? true, handoffFiles: discussion.buildHandoffFiles ?? "commit" });
    setBuildRunPolicy(discussion.buildRunPolicy ?? DEFAULT_BUILD_RUN_POLICY);
    setBuildSkillMode(discussion.buildSkillMode ?? DEFAULT_BUILD_SKILL_MODE);
    setBuildBudgetUsd(discussion.buildBudgetUsd ?? DEFAULT_BUILD_BUDGET_USD);
    setBuildTimeLimitMinutes(
      discussion.buildTimeLimitMinutes ?? DEFAULT_BUILD_TIME_LIMIT_MINUTES
    );
    setBuildAlwaysRequireIndependentVerifier(
      discussion.buildAlwaysRequireIndependentVerifier ??
        DEFAULT_BUILD_ALWAYS_REQUIRE_INDEPENDENT_VERIFIER
    );
    // Sync only when durable session settings actually change, not on unrelated status/poll updates.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [discussionConfigKey]);

  useEffect(() => {
    setMessage(null);
  }, [discussion.id]);

  const requiredInputTypes = useMemo(
    () => getRequiredCapabilityTypes(attachments.map((a) => a.category)),
    [attachments]
  );
  const capabilitiesById = useMemo(
    () => new Map(enabledModels.map((m) => [m.fullId, m.capabilities])),
    [enabledModels]
  );
  const participantRequiredInputTypes = participantRequiredInputTypesForMode(
    discussion.mode,
    requiredInputTypes
  );
  const compatibleSelected = selectParticipantModelIdsByInputSupport({
    mode: discussion.mode,
    selectedModelIds: selectedModels,
    capabilitiesById,
    requiredInputTypes,
  });
  const compatibleJudgeOptions = enabledModels.filter((model) =>
    supportsInputTypes(model.capabilities, requiredInputTypes)
  );
  const compatibleJudgeModelId = compatibleJudgeOptions.some(
    (model) => model.fullId === judgeModelId
  )
    ? judgeModelId
    : compatibleJudgeOptions[0]?.fullId ?? "";
  const modelsForSelector = enabledModels.map((m) => ({
    id: m.id,
    name: m.name,
    providerId: m.providerId,
    description: m.description,
    capabilities: m.capabilities,
    contextProfile: m.contextProfile,
  }));
  const isBuild = discussion.mode === "build";
  const buildContextRows = Array.from(
    new Set(
      isBuild && crew
        ? buildCrewModelIds(crew)
        : [...selectedModels, ...(judgeModelId ? [judgeModelId] : [])]
    )
  )
    .map((id) => enabledModels.find((model) => model.fullId === id))
    .filter(
      (model): model is ModelInfo & { fullId: string } =>
        Boolean(model?.contextProfile)
    );
  const resolvedRunner = resolveRunnerConnection(discussion);
  const runnerSelection = resolvedRunner
    ? {
        url: resolvedRunner.url,
        token: resolvedRunner.token,
        access: discussion.runnerAccess ?? "ask",
        source: resolvedRunner.source,
      }
    : null;
  const runnerReconnectNeeded = discussionNeedsLauncherReconnect(discussion);
  // A single-model chat talks to exactly the model chosen in "Model".
  const singleChat = discussion.mode === "chat";
  const hasEnoughModels = singleChat
    ? Boolean(compatibleJudgeModelId)
    : isBuild
      ? Boolean(crew?.architect.modelId)
      : hasEnoughParticipatingModels(discussion.mode, compatibleSelected.length);
  // A Build the Runner already made keeps its own access; one not yet sent uses the chosen ceiling.
  const cliAccess = buildCrewCliAccess(discussion, runPermissionProfile);
  const cliCrew = useCliWorkerCrewOptions(cliAccess, { enabled: isBuild });
  // CLI workers need Full access and are workers only (§3.12, §3.13), and each must be turned on and checked by the
  // Runner: it refuses such a crew otherwise, so the change is not saved.
  const cliRefusal = isBuild && crew
    ? buildCrewCliRefusal(crew, cliAccess)?.message ?? cliCrewAvailabilityRefusal(crew.workers.map((worker) => worker.modelId), cliCrew)
    : null;
  const canSave = canEdit && !busy && hasEnoughModels && !cliRefusal;

  const save = () => {
    if (!canSave) return;
    const saved = onSave({
      effort,
      modelIds: singleChat
        ? [compatibleJudgeModelId]
        : isBuild && crew
          ? buildCrewModelIds(crew)
          : compatibleSelected,
      judgeModelId: isBuild && crew
        ? crew.architect.modelId
        : compatibleJudgeModelId || compatibleSelected[0] || null,
      ...(isBuild && crew
        ? {
            reviewerModelId: crew.reviewer?.modelId ?? null,
            buildReviewerReasoningEffort: crew.reviewer?.reasoningEffort ?? null,
            buildFallbackReviewers: crew.fallbackReviewers ?? [],
            buildArchitectReasoningEffort: crew.architect.reasoningEffort,
            buildWorkers: crew.workers,
          }
        : {}),
      verbosity,
      styleNote,
      reasoningEffort,
      buildAnswerReview: discussion.mode === "build" ? planningOptions.answerReview : undefined,
      buildEvidenceGatedPlanning: discussion.mode === "build" ? planningOptions.evidenceGatedPlanning : undefined,
      buildSpecCopy: discussion.mode === "build" ? planningOptions.specCopy : undefined,
      buildHandoffFiles: discussion.mode === "build" ? planningOptions.handoffFiles : undefined,
      buildRunPolicy:
        discussion.mode === "build" ? buildRunPolicy : undefined,
      buildSkillMode:
        discussion.mode === "build" ? buildSkillMode : undefined,
      buildBudgetUsd: discussion.mode === "build" ? buildBudgetUsd : undefined,
      buildTimeLimitMinutes:
        discussion.mode === "build" ? buildTimeLimitMinutes : undefined,
      buildAlwaysRequireIndependentVerifier:
        discussion.mode === "build"
          ? buildAlwaysRequireIndependentVerifier
          : undefined,
    });
    if (saved) {
      setMessage("Saved. Resume will use these session settings.");
    }
  };

  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant={canEdit ? "success" : "secondary"}>
            {canEdit ? "Editable" : "Locked while running"}
          </Badge>
          <Badge variant="secondary">{discussion.mode}</Badge>
        </div>
        <CardTitle className="flex items-center gap-2 text-xl">
          <Settings2 className="h-5 w-5 text-primary" />
          Session settings
        </CardTitle>
        <CardDescription>
          These settings affect the next Resume or follow-up pass. The current
          transcript and produced files stay intact.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">
        {!canEdit && (
          <div className="flex items-start gap-2 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950 dark:border-amber-900 dark:bg-amber-950/30 dark:text-amber-100">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>Stop the session before changing models, effort, or runner.</span>
          </div>
        )}

        <fieldset disabled={!canEdit || busy} className="space-y-6">
          <div className="rounded-lg border bg-muted/25 p-4">
            <Label>Mode</Label>
            <p className="mt-1 text-sm text-muted-foreground">
              {getModeLabel(discussion.mode)} is fixed for this session. Start a
              new session to change modes.
            </p>
          </div>

          {discussion.mode === "build" ? (
            <BuildRunPolicyControl
              value={{
                ...planningOptions,
                runPolicy: buildRunPolicy,
                skillMode: buildSkillMode,
                budgetUsd: buildBudgetUsd,
                timeLimitMinutes: buildTimeLimitMinutes,
                alwaysRequireIndependentVerifier:
                  buildAlwaysRequireIndependentVerifier,
              }}
              onChange={(next) => {
                setPlanningOptions({ answerReview: next.answerReview ?? false, evidenceGatedPlanning: next.evidenceGatedPlanning ?? false, specCopy: next.specCopy ?? true, handoffFiles: next.handoffFiles ?? "commit" });
                setBuildRunPolicy(next.runPolicy);
                setBuildSkillMode(next.skillMode);
                setBuildBudgetUsd(next.budgetUsd);
                setBuildTimeLimitMinutes(next.timeLimitMinutes);
                setBuildAlwaysRequireIndependentVerifier(
                  next.alwaysRequireIndependentVerifier
                );
              }}
              planningOptionsLocked={Boolean(discussion.nativeBuildRunId && !discussion.nativeBuildRequestedAt)}
              disabled={!canEdit || busy}
            />
          ) : singleChat ? null : (
            <EffortSlider
              value={effort}
              onChange={setEffort}
              mode={discussion.mode}
            />
          )}

          <DetailControl
            verbosity={verbosity}
            onVerbosityChange={setVerbosity}
            styleNote={styleNote}
            onStyleNoteChange={setStyleNote}
            idPrefix="session"
            mode={discussion.mode}
          />

          {!isBuild && (
            <ReasoningControl
              value={reasoningEffort}
              onChange={setReasoningEffort}
            />
          )}

          {isBuild && crew && (
            <div className="space-y-2">
              <Label>Models</Label>
              <BuildCrewPicker
                guidance="compact"
                idPrefix="session-crew"
                models={enabledModels.map((model) => ({ fullId: model.fullId, name: model.name }))}
                architectModels={compatibleJudgeOptions.map((model) => ({ fullId: model.fullId, name: model.name }))}
                value={crew}
                onChange={setCrew}
                planning={{
                  evidenceGatedPlanning: planningOptions.evidenceGatedPlanning,
                  answerReview: planningOptions.answerReview,
                  alwaysRequireIndependentVerifier: buildAlwaysRequireIndependentVerifier,
                  runPolicy: buildRunPolicy,
                }}
                disabled={!canEdit || busy}
                cliWorkers={cliCrew.options}
                access={cliAccess}
              />
              {cliRefusal && (
                <p className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs" role="alert">
                  {cliRefusal}
                </p>
              )}
              {discussion.nativeBuildRunId && !discussion.nativeBuildRequestedAt && (
                <p className="rounded-md border border-warning/40 bg-warning-soft px-3 py-2 text-xs">
                  A paused Build switches to these models when you save; a running Build switches when
                  you next pause and resume it. Work already in progress keeps the model it started with.
                  If the current Architect fails, the Build asks you in &ldquo;Needs you&rdquo; which model
                  should take over.
                </p>
              )}
            </div>
          )}

          {!singleChat && !isBuild && (
            <ModelSelector
              models={modelsForSelector}
              selected={selectedModels}
              onChange={setSelectedModels}
              requiredInputTypes={participantRequiredInputTypes}
            />
          )}

          {discussion.mode === "build" && buildContextRows.length > 0 && (
            <div className="space-y-2">
              <Label>Build context windows</Label>
              <div className="space-y-1 text-sm">
                {buildContextRows.map((model) => {
                  const profile = model.contextProfile!;
                  const role = isBuild && crew
                    ? [
                        crew.architect.modelId === model.fullId ? "Architect" : null,
                        crew.reviewer?.modelId === model.fullId ? "Reviewer" : null,
                        crew.workers.some((worker) => worker.modelId === model.fullId) ? "Worker" : null,
                      ].filter(Boolean).join(" · ")
                    : judgeModelId === model.fullId
                      ? "Judge"
                      : "Worker";
                  return (
                    <div
                      key={model.fullId}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-muted/35 px-3 py-2"
                    >
                      <div className="min-w-0">
                        <span className="font-medium">{formatModelChoiceLabel(model.fullId, model.name)}</span>
                        <span className="ml-2 text-xs text-muted-foreground">
                          {role}
                        </span>
                      </div>
                      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                        <span>
                          {formatContextWindowTokens(
                            profile.contextWindowTokens
                          )}{" "}
                          context
                        </span>
                        {(profile.buildOutputReserveTokens ??
                          profile.maxOutputTokens) != null && (
                          <span>
                            {formatContextWindowTokens(
                              profile.buildOutputReserveTokens ??
                                profile.maxOutputTokens!
                            )}{" "}
                            reserve
                          </span>
                        )}
                        {profile.longContextQuality && (
                          <span>{profile.longContextQuality}</span>
                        )}
                        {profile.source === "override" && (
                          <Badge variant="warning">Override</Badge>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {!isBuild && compatibleJudgeOptions.length > 0 && (
            <div className="space-y-2">
              <Label>
                {singleChat ? "Model" : "Judge model"}
              </Label>
              <Select value={judgeModelId} onValueChange={setJudgeModelId}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {compatibleJudgeOptions.map((model) => (
                    <SelectItem key={model.fullId} value={model.fullId}>
                      {formatModelChoiceLabel(model.fullId, model.name)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}

          {runnerReconnectNeeded && (
            <p role="alert" className="text-sm text-destructive">
              Reconnect: run `aiboard` again in this project, then open the link it prints. This tab no longer has the session credential for its Runner.
            </p>
          )}
          {discussion.mode === "build" && (
            <RunnerSetup
              initialSelection={runnerSelection}
              disabled={!canEdit || busy}
              onChange={onRunnerChange}
              pickedFolderName={discussion.projectFolderName}
              launcherAccessCeiling={!discussion.nativeBuildRunId}
            />
          )}
        </fieldset>

        {!hasEnoughModels && (
          <p className="text-sm text-destructive">
            {participatingModelRequirementMessage(discussion.mode).replace(
              "participating",
              "compatible participating"
            )}
          </p>
        )}
        {message && <p className="text-sm text-emerald-600">{message}</p>}
        <Button type="button" onClick={save} disabled={!canSave}>
          <Save className="mr-2 h-4 w-4" />
          {busy ? "Saving..." : "Save session settings"}
        </Button>
      </CardContent>
    </Card>
  );
}
