import React, { useCallback, useEffect, useMemo, useState } from "react";
import { selectPersistedAgentIntentIdentity } from "@domain/entity-agent-intent-identity";
import { createIntent } from "@features/platform-device-intent";
import {
  AGENT_LEDGER_SYNC_MIN_VERSION,
  App18IdentityMockUnsupportedError,
  app18SeedGuard,
  createApp18IdentityRunner,
  createApp18Sdk,
  createIdentityStore,
  ledgerSyncRootIdFor,
  type App18IdentityStepState,
} from "@features/platform-agent-intent";
import {
  createLedgerSyncResultOrder,
  sessionWithDevice,
  type AddMemberIntent,
  type AddMemberIntentInput,
  type AddMemberJobState,
  type CreateSessionSdk,
} from "@features/platform-intent-wallet-sync";
import { getSdk } from "@ledgerhq/ledger-key-ring-protocol/index";
import { trustchainSelector } from "@ledgerhq/ledger-key-ring-protocol/store";
import type { TrustchainResult, WithDevice } from "@ledgerhq/ledger-key-ring-protocol/types";
import { withDevice } from "@ledgerhq/live-common/hw/deviceAccess";
import { DmkCompatTransport } from "@ledgerhq/live-dmk-shared";
import { useSelector, useStore } from "LLD/hooks/redux";
import { currentWriteGeneration, persistAgentIntentIdentity } from "~/renderer/storage";
import { ledgerKeyRingSessionSelector } from "~/setup/ledgerKeyRing";
import { useInstanceName } from "../../WalletSync/hooks/useInstanceName";
import { useTrustchainSdkSetup } from "../../WalletSync/hooks/useTrustchainSdk";
import { addMemberIntentLWDDefinition } from "../../WalletSync/deviceIntents/addMemberIntent/intentLWDDefinition";
import { LedgerSyncDeviceIntentExecutorLWD } from "../../WalletSync/deviceIntents/LedgerSyncDeviceIntentExecutorLWD";

// App-18 runs are not Ledger Sync runs: a late Ledger Sync result must not drop an App-18 one.
const app18ResultOrder = createLedgerSyncResultOrder();

/**
 * The App-18 identity of this instance: `start` restores it, or adds this instance to the
 * trustchain of the device seed, and `element` is the device step to mount meanwhile.
 */
export function useApp18IdentityStep() {
  const store = useStore();
  const { context: ledgerSyncContext, isMockEnv } = useTrustchainSdkSetup();
  const ledgerSyncApiBaseUrl = ledgerSyncContext.apiBaseUrl;
  const ledgerSyncTrustchain = useSelector(trustchainSelector);
  const name = useInstanceName();
  const [state, setState] = useState<App18IdentityStepState<AddMemberIntent>>({ status: "idle" });
  const runner = useMemo(() => createApp18IdentityRunner<AddMemberIntent>(setState), []);

  const start = useCallback(async () => {
    const keyRing = ledgerKeyRingSessionSelector(store.getState());
    if (isMockEnv || keyRing === null) {
      const error = keyRing
        ? new App18IdentityMockUnsupportedError()
        : new Error("The app config session is not set yet");
      setState({ status: "failed", error });
      return;
    }
    const { agentIntentEnvironment, trustchainApiBaseUrl } = keyRing;
    const createSdk = (withDeviceOf: WithDevice) =>
      createApp18Sdk({
        name,
        apiBaseUrl: trustchainApiBaseUrl,
        createSdk: context => getSdk(false, context, withDeviceOf),
      });
    const createSessionSdk: CreateSessionSdk = ({ dmk, sessionId }) =>
      createSdk(sessionWithDevice(() => new DmkCompatTransport(dmk, sessionId)));
    // A hard reset during the run must not bring its identity back into the new app.json.
    const generation = currentWriteGeneration();
    const assertNotReset = () => {
      if (currentWriteGeneration() !== generation) {
        throw new Error("The database was reset during the Agent Intent identity step");
      }
    };
    const persist = () =>
      persistAgentIntentIdentity(
        () => selectPersistedAgentIntentIdentity(store.getState()),
        generation,
      );

    await runner.start({
      dependencies: {
        store: createIdentityStore(
          {
            getState: store.getState,
            dispatch: action => {
              assertNotReset();
              return store.dispatch(action);
            },
          },
          agentIntentEnvironment,
        ),
        trustchain: createSdk(withDevice),
        persist,
      },
      options: {
        ledgerSyncRootId: ledgerSyncRootIdFor({
          trustchainApiBaseUrl,
          ledgerSync: { apiBaseUrl: ledgerSyncApiBaseUrl, trustchain: ledgerSyncTrustchain },
        }),
      },
      createDeviceStep: (deviceStep, { deliver, fail }) =>
        createIntent<AddMemberJobState, AddMemberIntentInput, undefined, TrustchainResult>(
          addMemberIntentLWDDefinition,
          {
            memberCredentials: deviceStep.memberCredentials,
            createSessionSdk,
            resultOrder: app18ResultOrder,
            onInitialResponse: app18SeedGuard(deviceStep),
          },
          {
            onResult: deliver,
            onJobStateChanged: jobState => {
              if (jobState.type === "failed") fail(jobState.error);
            },
          },
        ),
    });
  }, [store, runner, isMockEnv, name, ledgerSyncApiBaseUrl, ledgerSyncTrustchain]);

  const cancel = useCallback(() => runner.cancel(), [runner]);
  // A sheet closing after the step settled must not reset its result.
  const cancelDeviceStep = useCallback(() => runner.cancelDeviceStep(), [runner]);
  // Unmounted mid-step, the run would never settle; a later device result is still stored.
  useEffect(() => () => runner.cancel(), [runner]);

  const element =
    state.status === "device-step" ? (
      <LedgerSyncDeviceIntentExecutorLWD
        key={state.step.uuid}
        intent={state.step}
        minVersion={AGENT_LEDGER_SYNC_MIN_VERSION}
        onUserCancel={cancelDeviceStep}
      />
    ) : null;

  return { state, start, cancel, element };
}
