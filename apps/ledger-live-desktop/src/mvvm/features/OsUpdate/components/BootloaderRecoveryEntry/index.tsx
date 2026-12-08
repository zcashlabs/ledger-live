import React from "react";
import type { Device } from "@ledgerhq/live-common/hw/actions/types";
import { BootloaderRecoveryEntryView } from "./BootloaderRecoveryEntryView";
import { useBootloaderRecoveryEntryViewModel } from "./useBootloaderRecoveryEntryViewModel";

/** Tells the user the device is in bootloader mode, and asks the Manager to repair it. */
export function BootloaderRecoveryEntry({ device }: Readonly<{ device: Device }>) {
  return <BootloaderRecoveryEntryView {...useBootloaderRecoveryEntryViewModel(device)} />;
}
