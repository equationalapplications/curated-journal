import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  type ReactNode,
} from 'react';
import { AppState } from 'react-native';
import { File, Paths } from 'expo-file-system';
import { createActor } from 'xstate';
import { useSelector } from '@xstate/react';
import {
  modelHubMachine,
  type ModelHubApi,
  type ModelHubMachineEvents,
} from '@/machines/modelHubMachine';
import { checkNetworkGate } from '@/lib/networkGate';
import { verifyDownload, deletePartialFile } from '@/services/modelDownloadService';
import type { ModelDownloadController } from '@/services/modelDownloadController';
import { runModelSmokeTest } from '@/lib/modelSmokeTest';
import { isBelowComfortableRam, currentDeviceMemory } from '@/lib/modelLoadParams';
import type { DownloadPauseStateRecord, ModelDownloadStatus } from '@/services/modelDownloadState';
import {
  setModelPath,
  setModelId,
  getModelPath,
  clearModelPath,
} from '@/lib/entityStorage';
import { MODEL_CATALOG, type CuratedModelId } from '@/catalog/modelManifest';
import { deleteOrphanedCuratedModelFiles } from '@/services/modelFiles';

export type ModelHubRestoreState = {
  modelId: CuratedModelId;
  status: Extract<ModelDownloadStatus, 'downloading' | 'paused' | 'smoke-testing' | 'smoke-failed'>;
  pauseState: DownloadPauseStateRecord | null;
  /** A transfer is running in this process: the hub attaches to it (H9). */
  live?: boolean;
  /** The file finished while no hub was open: the hub verifies it (H9b). */
  finished?: boolean;
};

/** The saved row as the layout composes it from the controller's snapshot (the row omits the pause state). */
export type RestoreSource = {
  modelId: string | null;
  status: ModelDownloadStatus;
  pauseState: DownloadPauseStateRecord | null;
};

const RESTORABLE: ReadonlySet<string> = new Set(['downloading', 'paused', 'smoke-testing', 'smoke-failed']);

/** Null unless the saved status is restorable AND its model is still in the catalog. */
export function toRestoreState(
  record: RestoreSource | null,
  currentModelId: string | null = null,
): ModelHubRestoreState | null {
  if (!record || !record.modelId || !RESTORABLE.has(record.status)) return null;
  if (!MODEL_CATALOG.some((m) => m.id === record.modelId)) return null;
  // The identity is written only after the smoke test passes, and the marker
  // is cleared after that. A `smoke-testing` row for the model that is already
  // current means the app died between those two writes: the test passed, so
  // there is nothing to restore (the caller clears the stale row).
  if (record.status === 'smoke-testing' && record.modelId === currentModelId) return null;
  return {
    modelId: record.modelId as CuratedModelId,
    status: record.status as ModelHubRestoreState['status'],
    pauseState: record.pauseState,
  };
}

/**
 * The saved row, but only when the store agrees with memory. A write or clear
 * that did not land (`rowSaved: false`) leaves the stored row unknown — a
 * failed clear can leave a `paused` row on disk that still owns a partial — so
 * this rejects and every sweep that relies on it skips, as for an unreadable row.
 */
async function readSavedRow(downloads: ModelDownloadController) {
  const row = await downloads.readRow();
  if (!downloads.snapshot().rowSaved) throw new Error('download row not saved; stored row unknown');
  return row;
}

export function createModelHubApi(downloads: ModelDownloadController): ModelHubApi {
  return {
    downloads,
    checkNetwork: () => checkNetworkGate(),
    verifyDownload: (model) => {
      const file = new File(Paths.document, model.filename);
      return verifyDownload(file, model);
    },
    // Best effort: the machine calls this from synchronous actions, where a
    // throw would stop the hub actor and leave the screen with no way out.
    deletePartialFile: (filename) => {
      try {
        deletePartialFile(filename);
      } catch (cause) {
        console.warn('[model-hub] could not delete model file', filename, cause);
      }
    },
    runSmokeTest: (model) => {
      const file = new File(Paths.document, model.filename);
      return runModelSmokeTest({
        modelPath: file.uri,
        llamaConfig: model.llamaConfig,
        minComfortableRamBytes: model.minComfortableRamBytes,
      });
    },
    isLowMemoryFor: (model) =>
      isBelowComfortableRam(model.minComfortableRamBytes, currentDeviceMemory().totalMemoryBytes),
    deleteOrphanedModelFiles: async (keepModelId) => {
      let currentModelPath: string | null;
      try {
        currentModelPath = await getModelPath();
      } catch (cause) {
        // An unknown current path must never risk deleting the working model's file.
        console.warn('[model-hub] skipped orphan cleanup: current model path unknown', cause);
        return;
      }
      // A surviving paused row owns a partial that a later Resume needs; the
      // caller's keep id can be stale when its row clear failed. Only paused rows
      // restore with resume data (a failed row is never restored), so only they
      // spare their file. Unknown row: skip.
      let rowModelId: CuratedModelId | null;
      try {
        const row = await readSavedRow(downloads);
        rowModelId = row?.status === 'paused' ? ((row.modelId as CuratedModelId | null | undefined) ?? null) : null;
      } catch (cause) {
        console.warn('[model-hub] skipped orphan cleanup: download row unreadable', cause);
        return;
      }
      deleteOrphanedCuratedModelFiles({ keepModelId, alsoKeepModelId: rowModelId, currentModelPath });
    },
    setModelPath: async (model) => {
      const file = new File(Paths.document, model.filename);
      const previousPath = await getModelPath();
      await setModelPath(file.uri);
      try {
        await setModelId(model.id);
      } catch (cause) {
        // Never leave the path naming this model under another model's id:
        // the next launch would load it with the wrong config, and re-picking
        // it would retire (delete) the file that was just downloaded.
        try {
          if (previousPath) await setModelPath(previousPath);
          else await clearModelPath();
        } catch {
          // Best effort; the original failure is what the user needs to see.
        }
        throw cause;
      }
    },
    // Deliberately not wrapped in try/catch around the unlink: a rejection here
    // means the model file could not be removed, and the machine's
    // retiringCurrent state owns that failure branch — it can report "nothing
    // has changed" truthfully, because nothing has. Idempotence comes from the
    // `exists` guard below, and the clearModelPath() call must still run when
    // the file was already gone.
    //
    // The storage clear is the one failure that must NOT reject. By this point
    // the file is already deleted, so rejecting would tell the user nothing
    // changed when in fact their model is gone. Resolve with identityCleared:
    // false instead, and let the machine say what actually happened.
    retireCurrentModel: async () => {
      const path = await getModelPath();
      if (path) {
        const file = new File(path);
        if (file.exists) file.delete();
      }
      try {
        await clearModelPath();
        return { identityCleared: true };
      } catch (cause) {
        console.warn('[model-hub] retired the model file but could not clear its identity', cause);
        return { identityCleared: false };
      }
    },
    // Best-effort by contract (spec §4.2 B6, §6): this unlinks the outgoing file
    // after an import that has already succeeded and passed its smoke test. An
    // orphaned .gguf wastes disk but is recoverable; failing that import is not.
    // So swallow and warn rather than reject.
    deleteModelFile: async (path) => {
      try {
        const file = new File(path);
        if (file.exists) file.delete();
      } catch (cause) {
        console.warn('[model-hub] failed to delete model file', path, cause);
      }
    },
  };
}

type ModelHubContextValue = {
  send: (event: ModelHubMachineEvents) => void;
  stateValue: string;
  modelId: CuratedModelId | null;
  currentModelId: CuratedModelId | 'custom' | null;
  progress: { bytesWritten: number; totalBytes: number };
  error: { code: string; message: string } | null;
  pausedReason: 'user' | 'background' | 'restored' | 'strict' | null;
  displayName: string | null;
  /** Drops the saved download row and any live transfer. `rowSaved` says whether the clear landed. */
  abandonDownload: () => Promise<{ rowSaved: boolean }>;
  /** The saved download row, or null (may reject when it was never loaded). */
  readDownloadRow: () => Promise<{ modelId: string | null; status: ModelDownloadStatus } | null>;
};

const ModelHubContext = createContext<ModelHubContextValue | null>(null);

export function ModelHubProvider({
  api,
  restore,
  currentModelId,
  children,
}: {
  api: ModelHubApi;
  restore?: ModelHubRestoreState;
  currentModelId: CuratedModelId | 'custom' | null;
  children: ReactNode;
}) {
  const actor = useMemo(
    () => createActor(modelHubMachine, { input: { api, currentModelId } }).start(),
    [api, currentModelId],
  );

  useEffect(() => {
    return () => {
      actor.stop();
    };
  }, [actor]);

  useEffect(() => {
    if (!restore) return;
    actor.send({
      type: 'RESTORE_DOWNLOAD',
      modelId: restore.modelId,
      status: restore.status,
      pauseState: restore.pauseState,
      live: restore.live,
      finished: restore.finished,
    });
  }, [actor, restore]);

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'background') {
        actor.send({ type: 'APP_BACKGROUND' });
      } else if (nextState === 'active') {
        actor.send({ type: 'APP_FOREGROUND' });
      }
    });
    return () => subscription.remove();
  }, [actor]);

  const send = (event: ModelHubMachineEvents) => actor.send(event);
  const stateValue = useSelector(actor, (s) => s.value as string);
  const modelId = useSelector(actor, (s) => s.context.modelId);
  const currentModelIdFromActor = useSelector(actor, (s) => s.context.currentModelId);
  const progress = useSelector(actor, (s) => s.context.progress);
  const error = useSelector(actor, (s) => s.context.error);
  const pausedReason = useSelector(actor, (s) => s.context.pausedReason);
  const displayName = useSelector(actor, (s) => s.context.displayName);

  const value: ModelHubContextValue = {
    send,
    stateValue,
    modelId,
    currentModelId: currentModelIdFromActor,
    progress,
    error,
    pausedReason,
    displayName,
    abandonDownload: () => api.downloads.abandon(),
    readDownloadRow: () => readSavedRow(api.downloads),
  };

  return <ModelHubContext.Provider value={value}>{children}</ModelHubContext.Provider>;
}

export function useModelHub(): ModelHubContextValue {
  const ctx = useContext(ModelHubContext);
  if (!ctx) throw new Error('useModelHub requires ModelHubProvider');
  return ctx;
}
