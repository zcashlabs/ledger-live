import { useFeature } from "@features/platform-feature-flags";

export function useIsOsUpdateRecoveryEnabled(): boolean {
  return useFeature("ldmkOsUpdates")?.enabled ?? false;
}
