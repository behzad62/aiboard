"use client";

import React, { useEffect, useState } from "react";
import type { BuildRunPolicy, BuildSkillMode } from "@/lib/db/schema";
import {
  buildRunPolicyLabel,
  DEFAULT_BUILD_TIME_LIMIT_MINUTES,
} from "@/lib/orchestrator/build-policy";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import { usesBuildBudgetControls } from "@/lib/client/native-build-policy";

const POLICIES: Array<{
  value: BuildRunPolicy;
  description: string;
}> = [
  {
    value: "finish",
    description: "Plan, code, review and test until the job is done, blocked, or you stop it. No user-set cost or time cap.",
  },
  {
    value: "budgeted",
    description: "Do the same work, but stop when the estimated USD spend or active-time limit is reached, even if unfinished.",
  },
  {
    value: "plan_only",
    description: "Create a plan and tasks, then stop. No workers run and no implementation code is written.",
  },
];

const REVIEW_LEVELS: Array<{
  id: "focused" | "balanced" | "thorough";
  label: string;
  badge: string;
  description: string;
  evidenceGatedPlanning: boolean;
  alwaysRequireIndependentVerifier: boolean;
}> = [
  {
    id: "focused",
    label: "Focused",
    badge: "High-risk only",
    description:
      "Fastest for small & medium work. The Architect plans and reviews tasks directly; independent plan critique and final verification run for high-risk builds only.",
    evidenceGatedPlanning: false,
    alwaysRequireIndependentVerifier: false,
  },
  {
    id: "balanced",
    label: "Balanced",
    badge: "Risk-tiered",
    description:
      "Approve the spec and plan first. Low/medium tasks get lightweight independent inspection; deep checks, affected tests, and mutation probes run for high-risk core changes only.",
    evidenceGatedPlanning: true,
    alwaysRequireIndependentVerifier: false,
  },
  {
    id: "thorough",
    label: "Thorough",
    badge: "Every build",
    description:
      "Maximum verification. Independent plan critique, per-task independent review, and independent final verification run on every build, including low-risk ones.",
    evidenceGatedPlanning: true,
    alwaysRequireIndependentVerifier: true,
  },
];

export function activeReviewLevel(
  value: Pick<BuildRunPolicyValue, "evidenceGatedPlanning" | "alwaysRequireIndependentVerifier">
): "focused" | "balanced" | "thorough" | "custom" {
  const gated = value.evidenceGatedPlanning === true;
  const strict = value.alwaysRequireIndependentVerifier === true;
  if (!gated && !strict) return "focused";
  if (gated && !strict) return "balanced";
  if (gated && strict) return "thorough";
  return "custom";
}

export interface BuildRunPolicyValue {
  runPolicy: BuildRunPolicy;
  skillMode: BuildSkillMode;
  budgetUsd: number;
  timeLimitMinutes: number;
  alwaysRequireIndependentVerifier: boolean;
  evidenceGatedPlanning?: boolean;
  answerReview?: boolean;
  specCopy?: boolean;
  handoffFiles?: "commit" | "export_only";
}

interface BuildRunPolicyControlProps {
  value: BuildRunPolicyValue;
  onChange: (value: BuildRunPolicyValue) => void;
  disabled?: boolean;
  planningOptionsLocked?: boolean;
}

function numericValue(value: string): number {
  if (!value.trim()) return 0;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.max(0, parsed) : 0;
}

export function BuildRunPolicyControl({
  value,
  onChange,
  disabled = false,
  planningOptionsLocked = false,
}: BuildRunPolicyControlProps) {
  const [budgetUsdInput, setBudgetUsdInput] = useState(() =>
    String(value.budgetUsd)
  );
  const [timeLimitMinutesInput, setTimeLimitMinutesInput] = useState(() =>
    String(value.timeLimitMinutes)
  );

  useEffect(() => {
    setBudgetUsdInput(String(value.budgetUsd));
  }, [value.budgetUsd]);

  useEffect(() => {
    setTimeLimitMinutesInput(String(value.timeLimitMinutes));
  }, [value.timeLimitMinutes]);

  const commitBudgetUsd = () => {
    const budgetUsd = numericValue(budgetUsdInput);
    setBudgetUsdInput(String(budgetUsd));
    onChange({ ...value, budgetUsd });
  };

  const commitTimeLimitMinutes = () => {
    const timeLimitMinutes = Math.round(numericValue(timeLimitMinutesInput));
    setTimeLimitMinutesInput(String(timeLimitMinutes));
    onChange({ ...value, timeLimitMinutes });
  };

  return (
    <div className="space-y-4">
      <div className="space-y-2">
        <Label>When should AIBoard stop?</Label>
        <div className="grid gap-2 sm:grid-cols-3">
          {POLICIES.map((policy) => {
            const selected = value.runPolicy === policy.value;
            return (
              <button
                key={policy.value}
                type="button"
                disabled={disabled}
                onClick={() => onChange({ ...value, runPolicy: policy.value })}
                className={cn(
                  "rounded-lg border px-3 py-3 text-left text-sm transition-colors disabled:cursor-not-allowed disabled:opacity-60",
                  selected
                    ? "border-primary bg-primary/5 ring-2 ring-primary"
                    : "border-border hover:bg-accent"
                )}
              >
                <div className="font-medium">
                  {buildRunPolicyLabel(policy.value)}
                </div>
                <p className="mt-1 text-xs text-muted-foreground">
                  {policy.description}
                </p>
              </button>
            );
          })}
        </div>
      </div>

      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <Label>Review &amp; verification level</Label>
          {activeReviewLevel(value) === "custom" && (
            <span className="text-[11px] font-medium text-muted-foreground">Custom</span>
          )}
        </div>
        <div className="grid gap-2 sm:grid-cols-3">
          {REVIEW_LEVELS.map((level) => {
            const selected = activeReviewLevel(value) === level.id;
            const locked = disabled || planningOptionsLocked;
            return (
              <button
                key={level.id}
                type="button"
                disabled={locked}
                aria-pressed={selected}
                onClick={() =>
                  onChange({
                    ...value,
                    evidenceGatedPlanning: level.evidenceGatedPlanning,
                    alwaysRequireIndependentVerifier: level.alwaysRequireIndependentVerifier,
                  })
                }
                className={cn(
                  "rounded-lg border px-3 py-3 text-left text-sm transition-colors disabled:cursor-not-allowed disabled:opacity-60",
                  selected
                    ? "border-primary bg-primary/5 ring-2 ring-primary"
                    : "border-border hover:bg-accent"
                )}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium">{level.label}</span>
                  <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                    {level.badge}
                  </span>
                </div>
                <p className="mt-1 text-xs text-muted-foreground">
                  {level.description}
                </p>
              </button>
            );
          })}
        </div>
      </div>

      <p className="text-xs text-muted-foreground" role="note">
        Skill presets (Fast, Balanced, Strict, Safe) are not offered for Native Builds yet:
        the current runner does not apply them. They will return when they change execution.
      </p>

      <div className="flex items-start justify-between gap-4 rounded-lg border bg-muted/20 p-4">
        <div className="space-y-1">
          <Label htmlFor="build-always-independent-verifier">
            Independently verify the final build
          </Label>
          <p className="text-xs text-muted-foreground">
            The final Verifier checks the integrated result against the requirements, separately
            from individual task reviews. Off: this extra check runs for high-risk builds only.
            On: low-risk builds get it too.
          </p>
        </div>
        <Switch
          id="build-always-independent-verifier"
          checked={value.alwaysRequireIndependentVerifier}
          disabled={disabled}
          onCheckedChange={(alwaysRequireIndependentVerifier) =>
            onChange({ ...value, alwaysRequireIndependentVerifier })
          }
          aria-label="Independently verify the final build"
        />
      </div>

      {planningOptionsLocked ? <p className="rounded border p-3 text-xs text-muted-foreground">This run uses its recorded planning options. See the planning panel for the runner&apos;s saved policy, specification-copy and handoff settings.</p> : <fieldset className="space-y-3 rounded-lg border p-3" disabled={disabled}>
        <div className="flex items-center justify-between gap-3">
          <Label htmlFor="build-evidence-planning">Approve the plan and independently review tasks</Label>
          <Switch id="build-evidence-planning" checked={value.evidenceGatedPlanning === true} onCheckedChange={(checked) => onChange({ ...value, evidenceGatedPlanning: checked })} />
        </div>
        <p className="text-xs text-muted-foreground">
          On: your request becomes the specification, a separate model checks requirement coverage,
          and you approve the plan before coding starts. Each submitted worker task then gets its own
          independent review; higher-risk changes receive deeper checks and tests. Plan-only runs do
          not start workers.
        </p>
        <p className="text-xs text-muted-foreground">
          Off: the Architect plans and reviews tasks without this mandatory independent task-review
          gate. Risky plans can still receive a separate critique.
        </p>
        {planningOptionsLocked && <p className="text-xs">This run uses its saved planning policy and options. Start a new run to choose different options.</p>}
        {value.evidenceGatedPlanning && <>
          <div className="flex items-center justify-between gap-3">
            <Label htmlFor="build-answer-review">Review answers independently</Label>
            <Switch id="build-answer-review" checked={value.answerReview === true} onCheckedChange={(checked) => onChange({ ...value, answerReview: checked })} />
          </div>
          <p className="text-xs text-muted-foreground">When AIBoard answers a question instead of changing code, a separate model checks the answer. Off skips this additional check. It may require extra model calls.</p>
          <div className="flex items-center justify-between gap-3">
            <Label htmlFor="build-spec-copy">Save approved specification in project</Label>
            <Switch id="build-spec-copy" checked={value.specCopy !== false} disabled={disabled || planningOptionsLocked || value.handoffFiles === "export_only"} onCheckedChange={(checked) => onChange({ ...value, specCopy: checked })} />
          </div>
          <p className="text-xs text-muted-foreground">Copies the exact approved text into Git when handoff files are saved to the project.</p>
          <Label htmlFor="build-handoff-files">Handoff files</Label>
          <select id="build-handoff-files" className="w-full rounded border bg-background p-2 text-sm" value={value.handoffFiles ?? "commit"} onChange={(event) => onChange({ ...value, handoffFiles: event.target.value as "commit" | "export_only" })}>
            <option value="commit">Save to project</option><option value="export_only">Export only</option>
          </select>
          <p className="text-xs text-muted-foreground">Save to project records state at build stops. Export only writes no handoff files or specification copy; implementation files are still written.</p>
          <p className="text-xs text-muted-foreground">Changes beyond task scope block acceptance for Architect resolution. Secret and key files are refused, with secrets redacted from the reason.</p>
        </>}
      </fieldset>}

      {usesBuildBudgetControls(value.runPolicy) && (
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-2">
            <Label htmlFor="build-budget-usd">USD budget</Label>
            <Input
              id="build-budget-usd"
              type="number"
              inputMode="decimal"
              min={0}
              step="0.01"
              disabled={disabled}
              value={budgetUsdInput}
              onChange={(event) => setBudgetUsdInput(event.target.value)}
              onBlur={commitBudgetUsd}
            />
            <p className="text-xs text-muted-foreground">0 removes the USD limit. This is an estimated-cost guardrail, not an exact billing cap.</p>
          </div>
          <div className="space-y-2">
            <Label htmlFor="build-time-minutes">Time budget, minutes</Label>
            <Input
              id="build-time-minutes"
              type="number"
              inputMode="numeric"
              min={0}
              step="1"
              disabled={disabled}
              value={timeLimitMinutesInput}
              onChange={(event) => setTimeLimitMinutesInput(event.target.value)}
              onBlur={commitTimeLimitMinutes}
            />
            <p className="text-xs text-muted-foreground">
              0 removes the active-time limit. At least one limit (USD or active time) must be greater than 0. Default: {DEFAULT_BUILD_TIME_LIMIT_MINUTES} minutes.
            </p>
          </div>
        </div>
      )}
    </div>
  );
}
