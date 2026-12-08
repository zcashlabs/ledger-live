import React from "react";
import { render, screen, waitFor } from "tests/testSetup";
import Dashboard from "../Dashboard";
import { DeviceModelId } from "@ledgerhq/types-devices";
import { DeviceInfo } from "@ledgerhq/types-live";
import { Device } from "@ledgerhq/live-common/hw/actions/types";

jest.mock("../DeviceDashboard", () => ({
  __esModule: true,
  default: () => <div data-testid="device-dashboard">DeviceDashboard</div>,
}));

const mockGetLatestFirmware = jest.fn((_deviceInfo: unknown) => Promise.resolve(null));
jest.mock("@ledgerhq/live-common/device/use-cases/getLatestFirmwareForDeviceUseCase", () => ({
  getLatestFirmwareForDeviceUseCase: (deviceInfo: unknown) => mockGetLatestFirmware(deviceInfo),
}));

jest.mock("../FirmwareUpdate", () => ({
  __esModule: true,
  default: () => <div data-testid="firmware-update">FirmwareUpdate</div>,
}));

describe("Dashboard", () => {
  const dashboardProps = {
    device: {
      deviceId: "test-device",
      modelId: DeviceModelId.nanoX,
    } as Device,
    deviceInfo: {
      version: "1.0.0",
      isOSU: false,
      mcuVersion: "1.0",
      languageId: 0,
    } as DeviceInfo & { languageId: number },
    onRefreshDeviceInfo: jest.fn(),
    onReset: jest.fn(),
    appsToRestore: [],
    result: null,
  };

  it("renders FirmwareUpdate when result is null", () => {
    render(<Dashboard {...dashboardProps} />);
    expect(screen.getByTestId("firmware-update")).toBeInTheDocument();
    expect(screen.queryByTestId("device-dashboard")).toBeNull();
  });

  it("renders DeviceDashboard when result is provided", () => {
    const result = {
      appByName: {},
      appsListNames: [],
      installedAvailable: true,
      installed: [],
      installedLanguagePack: undefined,
      deviceInfo: dashboardProps.deviceInfo,
      deviceModelId: DeviceModelId.nanoX,
      deviceName: "Nano X",
      firmware: null,
      customImageBlocks: 0,
    };
    render(<Dashboard {...dashboardProps} result={result} />);
    expect(screen.getByTestId("device-dashboard")).toBeInTheDocument();
    expect(screen.queryByTestId("firmware-update")).toBeNull();
  });

  it("reports a firmware lookup that finds nothing", async () => {
    const onFirmwareError = jest.fn();

    render(<Dashboard {...dashboardProps} onFirmwareError={onFirmwareError} />);

    await waitFor(() => expect(onFirmwareError).toHaveBeenCalledWith(expect.any(Error)));
  });

  it("reports a failed firmware lookup", async () => {
    const error = new Error("offline");
    mockGetLatestFirmware.mockRejectedValueOnce(error);
    const onFirmwareError = jest.fn();

    render(<Dashboard {...dashboardProps} onFirmwareError={onFirmwareError} />);

    await waitFor(() => expect(onFirmwareError).toHaveBeenCalledWith(error));
  });
});
