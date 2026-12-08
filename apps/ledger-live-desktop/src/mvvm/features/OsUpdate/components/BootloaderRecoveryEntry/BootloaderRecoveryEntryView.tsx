import React from "react";
import { BootloaderDiscovered } from "@features/flow-device-os-update/web";
import type { BootloaderRecoveryEntryViewProps } from "./useBootloaderRecoveryEntryViewModel";

export function BootloaderRecoveryEntryView(props: Readonly<BootloaderRecoveryEntryViewProps>) {
  return <BootloaderDiscovered {...props} />;
}
