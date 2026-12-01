"use client";

import { useEffect } from "react";
import { startLauncherSessionSync } from "@/lib/client/local-runner-handoff";

/**
 * App-wide: keeps this tab participating in ephemeral same-origin multi-tab
 * Runner session sharing (BroadcastChannel, never persistent storage).
 */
export function LauncherSessionSync() {
  useEffect(() => startLauncherSessionSync(), []);
  return null;
}
