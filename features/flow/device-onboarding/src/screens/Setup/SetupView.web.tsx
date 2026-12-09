import React from "react";
import { IconButton } from "@ledgerhq/lumen-ui-react";
import { Close } from "@ledgerhq/lumen-ui-react/symbols";
import { Glow, type GlowParams } from "@shared/ui-glow/web";
import { DeviceActionContent } from "@features/platform-device-action-content";
import { setupTestIds } from "../../testIds";
import { SetupStepper } from "./components/SetupStepper/SetupStepper";
import type { SetupViewProps } from "./types";

const DESKTOP_GLOW_PARAMS: Partial<GlowParams> = {
  intensity: 0.47,
  opacity: 0.42,
  grain: 0.33,
  grainSize: 1,
  chroma: 0.07,
  dark: 0,
  softness: 1.43,
  width: 0.9,
  reach: 0.11,
  topReach: 1.47,
  contrast: 0.16,
  ceiling: 0,
  spreadX: 2.88,
  balance: 1,
};

export function SetupView({
  actionModelId,
  deviceName,
  title,
  stepper,
  closeLabel,
  onAskLeave,
}: SetupViewProps) {
  return (
    <div
      className="relative isolate flex size-full flex-col bg-canvas"
      data-testid={setupTestIds.screen}
    >
      <div className="pointer-events-none absolute inset-0 -z-10">
        <Glow
          testID={setupTestIds.glow}
          showTop
          showBottom={false}
          canvasColor="var(--background-canvas)"
          params={DESKTOP_GLOW_PARAMS}
        />
      </div>
      <div className="flex h-48 shrink-0 items-center justify-end px-16 pt-8">
        {onAskLeave ? (
          <IconButton
            appearance="no-background"
            size="md"
            icon={Close}
            aria-label={closeLabel}
            data-testid={setupTestIds.close}
            onClick={onAskLeave}
          />
        ) : null}
      </div>
      <div className="flex flex-1 flex-col items-center justify-center px-16">
        <DeviceActionContent
          action="continue"
          deviceModelId={actionModelId}
          deviceName={deviceName}
          title={title}
        />
      </div>
      <div className="mx-auto flex w-full max-w-md flex-col gap-16 p-16 pb-24">
        <SetupStepper {...stepper} />
      </div>
    </div>
  );
}
