import type { DeviceManagementKit } from "@ledgerhq/device-management-kit";

export async function disconnectDmkSessions(
  dmk: DeviceManagementKit,
  wired: boolean,
): Promise<void> {
  const connection = wired ? "USB" : "BLE";
  await Promise.allSettled(
    dmk
      .listConnectedDevices()
      .filter(({ type }) => type === connection)
      .map(({ sessionId }) => dmk.disconnect({ sessionId })),
  );
}
