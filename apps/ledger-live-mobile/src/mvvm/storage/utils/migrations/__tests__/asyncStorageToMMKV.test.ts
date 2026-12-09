import { AGENT_INTENT_IDENTITY_KEY } from "@domain/entity-agent-intent-identity";
import asyncStorageWrapper from "LLM/storage/asyncStorageWrapper";
import mmkvStorageWrapper from "LLM/storage/mmkvStorageWrapper";
import { STORAGE_TYPE } from "LLM/storage/constants";
import { migrator } from "../asyncStorageToMMKV";
import { MIGRATION_STATUS } from "../constants";
import { MigrationStatus } from "../types";

afterEach(() => jest.restoreAllMocks());

describe("migrateData", () => {
  const getStringReturnValueMap: Record<string, string | null> = {
    key1: "value1",
    key2: null,
  };
  const keys = Object.keys(getStringReturnValueMap);
  let asKeyMethod: jest.SpyInstance;
  let asGetStringMethod: jest.SpyInstance;
  let mmkvSaveStringMethod: jest.SpyInstance;

  beforeEach(async () => {
    asKeyMethod = jest.spyOn(asyncStorageWrapper, "keys").mockResolvedValue(keys);
    asGetStringMethod = jest
      .spyOn(asyncStorageWrapper, "getString")
      .mockImplementation(key => Promise.resolve(getStringReturnValueMap[key]));
    mmkvSaveStringMethod = jest
      .spyOn(mmkvStorageWrapper, "saveString")
      .mockImplementation(() => undefined);

    await migrator.migrateData();
  });

  it("should call asyncStorageWrapper.keys", () => {
    expect(asKeyMethod).toHaveBeenCalled();
  });

  it.each(keys)("should call asyncStorageWrapper.getString for key %s", key => {
    expect(asGetStringMethod).toHaveBeenCalledWith(key);
  });

  it.each(keys.filter(key => getStringReturnValueMap[key] !== null))(
    "should call mmkvStorageWrapper.saveString for key %s with non-null value",
    key => {
      expect(mmkvSaveStringMethod).toHaveBeenCalledWith(key, getStringReturnValueMap[key]);
    },
  );
});

describe("migrate", () => {
  let markMigrationStatusInProgressMethod: jest.SpyInstance;
  let markMigrationStatusCompletedMethod: jest.SpyInstance;
  let selectMMKVStorageMethod: jest.SpyInstance;

  beforeEach(async () => {
    // Arrange
    const state = {
      storageType: STORAGE_TYPE.ASYNC_STORAGE,
      migrationStatus: MIGRATION_STATUS.NOT_STARTED,
      numberOfReadErrors: 0,
    };
    markMigrationStatusInProgressMethod = jest
      .spyOn(migrator, "markMigrationStatusInProgress")
      .mockImplementation(() => undefined);
    markMigrationStatusCompletedMethod = jest
      .spyOn(migrator, "markMigrationStatusCompleted")
      .mockImplementation(() => undefined);
    selectMMKVStorageMethod = jest
      .spyOn(migrator, "selectMMKVStorage")
      .mockImplementation(() => undefined);

    // Act
    await migrator.migrate(state);
  });

  it("should call migrator.markMigrationStatusInProgressMethod", () => {
    expect(markMigrationStatusInProgressMethod).toHaveBeenCalled();
  });

  it("should call migrator.markMigrationStatusCompleted", () => {
    expect(markMigrationStatusCompletedMethod).toHaveBeenCalled();
  });

  it("should call migrator.selectMMKVStorage", () => {
    expect(selectMMKVStorageMethod).toHaveBeenCalled();
  });
});

describe("handleMigration", () => {
  let migrateMethod: jest.SpyInstance;

  function setupTests(migrationStatus: MigrationStatus) {
    beforeEach(() => {
      // Arrange
      migrateMethod = jest.spyOn(migrator, "migrate").mockResolvedValue(true);

      // Act
      migrator.handleMigration({
        storageType: STORAGE_TYPE.ASYNC_STORAGE,
        migrationStatus,
        numberOfReadErrors: 0,
      });
    });
  }

  describe("when migration status is not-started", () => {
    setupTests(MIGRATION_STATUS.NOT_STARTED);

    it("should call migrate", () => {
      expect(migrateMethod).toHaveBeenCalled();
    });
  });

  describe("when migration status is in-progress", () => {
    setupTests(MIGRATION_STATUS.IN_PROGRESS);

    it("should call migrate", () => {
      expect(migrateMethod).toHaveBeenCalled();
    });
  });

  describe("when migration status is completed", () => {
    setupTests(MIGRATION_STATUS.COMPLETED);

    it("should not call migrate", () => {
      expect(migrateMethod).not.toHaveBeenCalled();
    });
  });
});

describe("resetMigration", () => {
  let deleteAllMethod: jest.SpyInstance;
  let markMigrationStatusNotStartedMethod: jest.SpyInstance;

  beforeEach(async () => {
    // Arrange
    deleteAllMethod = jest
      .spyOn(mmkvStorageWrapper, "deleteAll")
      .mockImplementation(() => Promise.resolve());
    markMigrationStatusNotStartedMethod = jest
      .spyOn(migrator, "markMigrationStatusNotStarted")
      .mockImplementation(() => undefined);

    // Act
    await migrator.resetMigration({
      storageType: STORAGE_TYPE.MMKV,
      migrationStatus: MIGRATION_STATUS.COMPLETED,
      numberOfReadErrors: 0,
    });
  });

  it("should call deleteAll #mmkvStorage.deleteAll", () => {
    expect(deleteAllMethod).toHaveBeenCalled();
  });

  it("should call markMigrationStatusNotStarted #markMigrationStatusNotStarted", () => {
    expect(markMigrationStatusNotStartedMethod).toHaveBeenCalled();
  });
});

describe("the App-18 identity", () => {
  const identity = JSON.stringify({ production: { memberCredentials: "kept" } });

  it("should not complete the migration or switch to MMKV when the identity cannot be read", async () => {
    jest.spyOn(asyncStorageWrapper, "keys").mockResolvedValue([AGENT_INTENT_IDENTITY_KEY, "key1"]);
    jest.spyOn(asyncStorageWrapper, "getString").mockResolvedValue("value1");
    jest.spyOn(asyncStorageWrapper, "getStringStrict").mockRejectedValue(new Error("I/O"));
    jest.spyOn(mmkvStorageWrapper, "saveString").mockImplementation(() => undefined);
    jest.spyOn(migrator, "markMigrationStatusInProgress").mockImplementation(() => undefined);
    const completed = jest
      .spyOn(migrator, "markMigrationStatusCompleted")
      .mockImplementation(() => undefined);
    jest.spyOn(console, "error").mockImplementation(() => undefined);
    const state = {
      storageType: STORAGE_TYPE.ASYNC_STORAGE,
      migrationStatus: MIGRATION_STATUS.NOT_STARTED,
      numberOfReadErrors: 0,
    };

    await expect(migrator.migrate(state)).resolves.toBe(false);

    expect(completed).not.toHaveBeenCalled();
    expect(state.storageType).toBe(STORAGE_TYPE.ASYNC_STORAGE);
  });

  async function migrateOnce() {
    jest.spyOn(migrator, "markMigrationStatusInProgress").mockImplementation(() => undefined);
    jest.spyOn(migrator, "markMigrationStatusCompleted").mockImplementation(() => undefined);
    return migrator.migrate({
      storageType: STORAGE_TYPE.ASYNC_STORAGE,
      migrationStatus: MIGRATION_STATUS.NOT_STARTED,
      numberOfReadErrors: 0,
    });
  }

  it("should keep the identity through a reset, for this session, the next startup and the migration", async () => {
    jest.spyOn(migrator, "markMigrationStatusNotStarted").mockImplementation(() => undefined);
    mmkvStorageWrapper.saveString(AGENT_INTENT_IDENTITY_KEY, identity);
    const state = {
      storageType: STORAGE_TYPE.MMKV,
      migrationStatus: MIGRATION_STATUS.COMPLETED,
      numberOfReadErrors: 0,
    };

    await migrator.resetMigration(state);

    expect(state.storageType).toBe(STORAGE_TYPE.ASYNC_STORAGE);
    await expect(asyncStorageWrapper.getStrict(AGENT_INTENT_IDENTITY_KEY)).resolves.toEqual(
      JSON.parse(identity),
    );
    await expect(migrateOnce()).resolves.toBe(true);
    expect(mmkvStorageWrapper.getString(AGENT_INTENT_IDENTITY_KEY)).toBe(identity);
  });

  it("should not let a later migration bring an older identity back", async () => {
    jest.spyOn(migrator, "markMigrationStatusNotStarted").mockImplementation(() => undefined);
    mmkvStorageWrapper.saveString(AGENT_INTENT_IDENTITY_KEY, identity);
    await migrator.resetMigration({
      storageType: STORAGE_TYPE.MMKV,
      migrationStatus: MIGRATION_STATUS.COMPLETED,
      numberOfReadErrors: 0,
    });
    await migrateOnce();
    const newer = JSON.stringify({ production: { memberCredentials: "newer" } });
    mmkvStorageWrapper.saveString(AGENT_INTENT_IDENTITY_KEY, newer);

    await migrateOnce();

    expect(mmkvStorageWrapper.getString(AGENT_INTENT_IDENTITY_KEY)).toBe(newer);
  });

  it("should not copy an older MMKV identity over the live one while the app is still on AsyncStorage", async () => {
    jest.spyOn(migrator, "markMigrationStatusNotStarted").mockImplementation(() => undefined);
    const live = JSON.stringify({ production: { memberCredentials: "live" } });
    await asyncStorageWrapper.saveString(AGENT_INTENT_IDENTITY_KEY, live);
    mmkvStorageWrapper.saveString(AGENT_INTENT_IDENTITY_KEY, identity);

    await migrator.resetMigration({
      storageType: STORAGE_TYPE.ASYNC_STORAGE,
      migrationStatus: MIGRATION_STATUS.IN_PROGRESS,
      numberOfReadErrors: 0,
    });

    await expect(asyncStorageWrapper.getString(AGENT_INTENT_IDENTITY_KEY)).resolves.toBe(live);
  });
});
