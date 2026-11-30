import { assign, fromCallback, fromPromise, setup } from 'xstate';
import { getCuratedModel, type CuratedModel, type CuratedModelId } from '@/catalog/modelManifest';
import { classifyDownloadError, coerceInt64 } from '@/lib/downloadErrorTaxonomy';
import type { NetworkGateState } from '@/lib/networkGate';
import type { DownloadPauseStateRecord, ModelDownloadStatus } from '@/services/modelDownloadState';

export type ModelHubMachineEvents =
  | { type: 'SELECT_MODEL'; modelId: CuratedModelId }
  | { type: 'IMPORT_CUSTOM' }
  | { type: 'CHECK_NETWORK' }
  | { type: 'CELLULAR_CONFIRM' }
  | { type: 'CELLULAR_CANCEL' }
  | { type: 'DOWNLOAD_PROGRESS'; bytesWritten: number; totalBytes: number }
  | { type: 'DOWNLOAD_COMPLETE' }
  | { type: 'PAUSE' }
  | { type: 'RESUME' }
  | { type: 'APP_BACKGROUND' }
  | { type: 'APP_FOREGROUND' }
  | { type: 'FAIL'; code: 'network' | 'disk-full' | 'unknown'; message: string }
  | { type: 'RETRY' }
  | { type: 'CHOOSE_ANOTHER' }
  | { type: 'LEAVE_WAITING' }
  | { type: 'IMPORT_SMOKE_OK'; retirePath?: string | null }
  | { type: 'IMPORT_FAILED'; message: string }
  | { type: 'SET_DISPLAY_NAME'; displayName: string }
  | {
      type: 'RESTORE_DOWNLOAD';
      modelId: CuratedModelId;
      status: 'downloading' | 'paused' | 'smoke-testing' | 'smoke-failed';
      pauseState: DownloadPauseStateRecord | null;
    };

export type ModelHubApi = {
  checkNetwork: () => Promise<NetworkGateState>;
  startDownload: (
    model: CuratedModel,
    onProgress: (p: { bytesWritten: number; totalBytes: number }) => void,
  ) => Promise<boolean>;
  resumeDownload: (
    pauseState: DownloadPauseStateRecord,
    onProgress: (p: { bytesWritten: number; totalBytes: number }) => void,
  ) => Promise<boolean>;
  pauseDownload: () => Promise<DownloadPauseStateRecord | null>;
  verifyDownload: (model: CuratedModel) => boolean;
  deletePartialFile: (filename: string) => void;
  runSmokeTest: (model: CuratedModel) => Promise<{ ok: boolean }>;
  persistDownloadState: (record: {
    modelId: CuratedModelId | null;
    status: ModelDownloadStatus;
    pauseState: DownloadPauseStateRecord | null;
  }) => Promise<void>;
  clearDownloadState: () => Promise<void>;
  /** The saved download row's model id when its status is `paused`, else null. May reject. */
  readDownloadModelId: () => Promise<CuratedModelId | null>;
  setModelPath: (model: CuratedModel) => Promise<void>;
  retireCurrentModel: () => Promise<RetireOutcome>;
  deleteModelFile: (path: string) => Promise<void>;
  isLowMemoryFor: (model: CuratedModel) => boolean;
  deleteOrphanedModelFiles: (keepModelId: CuratedModelId | null) => Promise<void>;
};

/**
 * Resolving means the outgoing file is gone — the unlink is the commitment
 * point, so a rejection can only mean the unlink itself failed and the model is
 * still on disk. `identityCleared` reports the bookkeeping that follows: when
 * false, the stored path and id still name a file that no longer exists, and
 * the launch-time reconciliation in `_layout.tsx` is what cleans that up.
 */
export type RetireOutcome = { identityCleared: boolean };

export type ModelHubMachineInput = {
  api: ModelHubApi;
  currentModelId?: CuratedModelId | 'custom' | null;
};

type ErrorCode = 'network' | 'disk-full' | 'unknown' | 'verify' | 'smoke' | 'retire' | 'commit';

type Context = {
  api: ModelHubApi;
  currentModelId: CuratedModelId | 'custom' | null;
  modelId: CuratedModelId | null;
  progress: { bytesWritten: number; totalBytes: number };
  error: { code: ErrorCode; message: string } | null;
  pauseState: DownloadPauseStateRecord | null;
  pausedReason: 'user' | 'background' | 'restored' | null;
  displayName: string | null;
  smokeKilled: boolean;
  /** The network check guards a continuation of an existing download (restore, resume, retry), not a fresh start. */
  continuation: boolean;
  /** Paused with no live download to pause (left the network check): the pause state is already the truth. */
  idlePause: boolean;
};

export function smokeFailureMessage(displayName: string, memoryLikely: boolean): string {
  return memoryLikely
    ? `This device most likely ran out of memory while loading ${displayName}. Close other apps and try again, or choose another model.`
    : `${displayName} could not run on this device. Try again, or choose another model.`;
}

/** The smoke test passed, but storing the model's identity failed. */
export class ModelCommitError extends Error {
  constructor(cause: unknown) {
    super('Could not store the model identity');
    this.name = 'ModelCommitError';
    this.cause = cause;
  }
}

/**
 * The smoke test in flight in this process, if any. Its native load keeps
 * running when the hub closes (the actor stops, the promise does not), so the
 * `smoke-testing` marker it wrote is not evidence of a kill until it settles.
 */
let liveSmokeTest: Promise<unknown> | null = null;

/** Resolves once no smoke test is running in this process. Never rejects. */
export function smokeTestSettled(): Promise<void> {
  return (liveSmokeTest ?? Promise.resolve()).then(
    () => undefined,
    () => undefined,
  );
}

/**
 * Marker → load → commit, all in one promise. The marker write must finish
 * before the load starts: the OS can kill the app at any point after that, and
 * relaunch reads this row. On success the identity is written before the
 * marker is cleared (spec B5). A kill in between leaves a `smoke-testing`
 * marker for a model that is already current; `toRestoreState` recognises
 * that row as a pass and the hub clears it. An identity-write failure rejects
 * as `ModelCommitError`. On failure the row records `smoke-failed`, so a closed
 * hub never leaves a `smoke-testing` marker that later reads as a kill.
 */
async function runSmokeTestAndCommit(
  api: ModelHubApi,
  model: CuratedModel,
): Promise<{ ok: boolean }> {
  await api.persistDownloadState({ modelId: model.id, status: 'smoke-testing', pauseState: null });
  let result: Awaited<ReturnType<ModelHubApi['runSmokeTest']>>;
  try {
    result = await api.runSmokeTest(model);
  } catch (error) {
    await recordSmokeFailure(api, model);
    throw error;
  }
  if (!result.ok) {
    await recordSmokeFailure(api, model);
    return result;
  }
  try {
    await api.setModelPath(model);
  } catch (cause) {
    await api
      .persistDownloadState({ modelId: model.id, status: 'failed', pauseState: null })
      .catch(() => undefined);
    throw new ModelCommitError(cause);
  }
  await api.clearDownloadState().catch(() => undefined);
  return result;
}

function recordSmokeFailure(api: ModelHubApi, model: CuratedModel): Promise<void> {
  return api
    .persistDownloadState({ modelId: model.id, status: 'smoke-failed', pauseState: null })
    .catch(() => undefined);
}

export const modelHubMachine = setup({
  types: {
    context: {} as Context,
    events: {} as ModelHubMachineEvents,
    input: {} as ModelHubMachineInput,
  },
  actors: {
    checkNetworkActor: fromPromise(async ({ input }: { input: { api: ModelHubApi } }) =>
      input.api.checkNetwork(),
    ),
    runDownload: fromCallback(
      ({
        sendBack,
        input,
      }: {
        sendBack: (event: ModelHubMachineEvents) => void;
        input: { api: ModelHubApi; model: CuratedModel; pauseState: DownloadPauseStateRecord | null };
      }) => {
        let cancelled = false;
        const onProgress = (p: { bytesWritten: number; totalBytes: number }) => {
          if (!cancelled) {
            // Coerce again at this boundary: the service normalizes its own
            // payloads, but api implementations are injected and this context
            // is rendered with plain number arithmetic.
            sendBack({
              type: 'DOWNLOAD_PROGRESS',
              bytesWritten: coerceInt64(p.bytesWritten),
              totalBytes: coerceInt64(p.totalBytes),
            });
          }
        };
        (async () => {
          try {
            const completed = input.pauseState?.resumeData
              ? await input.api.resumeDownload(input.pauseState, onProgress)
              : await input.api.startDownload(input.model, onProgress);
            if (!cancelled && completed) sendBack({ type: 'DOWNLOAD_COMPLETE' });
          } catch (error) {
            if (!cancelled) {
              const message = error instanceof Error ? error.message : String(error);
              sendBack({ type: 'FAIL', code: classifyDownloadError(error), message });
            }
          }
        })();
        return () => {
          cancelled = true;
        };
      },
    ),
    pauseTask: fromPromise(
      async ({
        input,
      }: {
        input: {
          api: ModelHubApi;
          modelId: CuratedModelId | null;
          pausedReason: Context['pausedReason'];
          pauseState: DownloadPauseStateRecord | null;
          idlePause: boolean;
          continuation: boolean;
        };
      }) => {
        // No live download to pause. A pause from the network check persists
        // the row as paused with the kept pause state; a restored pause's row
        // is already persisted.
        if (input.idlePause) {
          // A fresh pick has no row to hold: persisting one would trap the user in paused.
          if (!input.continuation) return input.pauseState;
          await input.api.persistDownloadState({
            modelId: input.modelId,
            status: 'paused',
            pauseState: input.pauseState,
          });
          return input.pauseState;
        }
        if (input.pausedReason === 'restored') return input.pauseState;
        const pauseState = await input.api.pauseDownload();
        await input.api.persistDownloadState({ modelId: input.modelId, status: 'paused', pauseState });
        return pauseState;
      },
    ),
    verifyTask: fromPromise(
      async ({ input }: { input: { api: ModelHubApi; model: CuratedModel } }) =>
        input.api.verifyDownload(input.model),
    ),
    smokeTestTask: fromPromise(
      async ({ input }: { input: { api: ModelHubApi; model: CuratedModel } }) => {
        const run = runSmokeTestAndCommit(input.api, input.model);
        liveSmokeTest = run;
        void run.then(clearLive, clearLive);
        function clearLive() {
          if (liveSmokeTest === run) liveSmokeTest = null;
        }
        return run;
      },
    ),
    retireTask: fromPromise(async ({ input }: { input: { api: ModelHubApi } }) =>
      input.api.retireCurrentModel(),
    ),
  },
}).createMachine({
  id: 'modelHub',
  initial: 'selecting',
  context: ({ input }) => ({
    api: input.api,
    currentModelId: input.currentModelId ?? null,
    modelId: null,
    progress: { bytesWritten: 0, totalBytes: -1 },
    error: null,
    pauseState: null,
    pausedReason: null,
    displayName: null,
    smokeKilled: false,
    continuation: false,
    idlePause: false,
  }),
  on: {
    SET_DISPLAY_NAME: { actions: assign({ displayName: ({ event }) => event.displayName }) },
  },
  states: {
    selecting: {
      on: {
        SELECT_MODEL: [
          {
            guard: ({ event, context }) => event.modelId === context.currentModelId,
            target: 'checkingExisting',
            actions: [
              // Picking a different model abandons any saved continuation row
              // (e.g. kept by LEAVE_WAITING): it would otherwise resume later.
              ({ context, event }) => {
                if (context.modelId && context.modelId !== event.modelId) {
                  void context.api.clearDownloadState().catch((cause) =>
                    console.warn('[model-hub] could not clear the abandoned download row', cause),
                  );
                }
              },
              assign({
                modelId: ({ event }) => event.modelId,
                error: null,
                pauseState: null,
                pausedReason: null,
                continuation: false,
              }),
            ],
          },
          {
            target: 'retiringCurrent',
            actions: [
              // Picking a different model abandons any saved continuation row
              // (e.g. kept by LEAVE_WAITING): it would otherwise resume later.
              ({ context, event }) => {
                if (context.modelId && context.modelId !== event.modelId) {
                  void context.api.clearDownloadState().catch((cause) =>
                    console.warn('[model-hub] could not clear the abandoned download row', cause),
                  );
                }
              },
              assign({
                modelId: ({ event }) => event.modelId,
                error: null,
                // Re-picking the model whose saved row is still held keeps its
                // resume data: it resumes (behind the network check) instead
                // of restarting from zero over the saved row.
                pauseState: ({ context, event }) =>
                  event.modelId === context.modelId ? context.pauseState : null,
                pausedReason: null,
                continuation: ({ context, event }) =>
                  event.modelId === context.modelId && (context.pauseState !== null || context.continuation),
              }),
            ],
          },
        ],
        IMPORT_CUSTOM: { target: 'customImport' },
        RESTORE_DOWNLOAD: [
          {
            guard: ({ event }) => event.status === 'paused',
            target: 'paused',
            actions: assign({
              modelId: ({ event }) => event.modelId,
              pauseState: ({ event }) => event.pauseState,
              pausedReason: 'restored' as const,
              idlePause: false,
              error: null,
            }),
          },
          {
            guard: ({ event }) => event.status === 'smoke-testing' || event.status === 'smoke-failed',
            target: 'smokeFailed',
            actions: assign({
              modelId: ({ event }) => event.modelId,
              pauseState: null,
              smokeKilled: ({ event }) => event.status === 'smoke-testing',
              error: null,
            }),
          },
          {
            target: 'checkingExisting',
            actions: assign({
              modelId: ({ event }) => event.modelId,
              pauseState: ({ event }) => event.pauseState,
              continuation: true,
              error: null,
            }),
          },
        ],
      },
    },
    checkingExisting: {
      entry: ({ context }) => {
        void context.api.deleteOrphanedModelFiles(context.modelId);
      },
      invoke: {
        src: 'verifyTask',
        input: ({ context }) => ({
          api: context.api,
          model: getCuratedModel(context.modelId as CuratedModelId),
        }),
        onDone: [
          { guard: ({ event }) => event.output === true, target: 'smokeTest' },
          { target: 'confirmingNetwork' },
        ],
        onError: [
          { target: 'confirmingNetwork' },
        ],
      },
    },
    retiringCurrent: {
      invoke: {
        src: 'retireTask',
        input: ({ context }) => ({ api: context.api }),
        // currentModelId is cleared in both done branches: the file is gone the
        // moment this resolves, so leaving it set would render a deleted model
        // as Current and block re-selecting it.
        onDone: [
          {
            guard: ({ event }) => event.output.identityCleared,
            target: 'checkingExisting',
            actions: assign({ currentModelId: null }),
          },
          {
            // The model really was removed — only its stored identity outlived
            // it. Saying "nothing has changed" here would be a lie about an
            // irreversible action, so the message has to distinguish the two.
            target: 'selecting',
            actions: assign({
              currentModelId: null,
              error: {
                code: 'retire' as const,
                message:
                  'Your model was removed, but its saved details could not be cleared. Pick a model to finish.',
              },
            }),
          },
        ],
        onError: {
          // Reached only when the unlink itself failed, so the model is still
          // installed and currentModelId is still true.
          target: 'selecting',
          actions: assign({
            error: {
              code: 'retire' as const,
              message: 'Your current model could not be removed, so nothing has changed. Try again.',
            },
          }),
        },
      },
    },
    confirmingNetwork: {
      on: {
        // Nothing is downloading yet: re-pause so the next foreground re-checks
        // (fresh starts too: a late wifi result must not start a download while
        // backgrounded; a fresh pause persists nothing, see pauseTask).
        APP_BACKGROUND: {
          target: 'paused',
          actions: assign({ pausedReason: 'background' as const, idlePause: true }),
        },
      },
      invoke: {
        src: 'checkNetworkActor',
        input: ({ context }) => ({ api: context.api }),
        onDone: [
          { guard: ({ event }) => event.output === 'wifi', target: 'downloading' },
          { guard: ({ event }) => event.output === 'cellular', target: 'cellularConfirm' },
          { target: 'awaitingWifi' },
        ],
        onError: {
          // The list is on screen and has no Retry button, so go back to it
          // with the error in the banner (same as retiringCurrent).
          target: 'selecting',
          actions: assign({
            error: { code: 'network' as const, message: 'Could not check your connection. Try again.' },
          }),
        },
      },
    },
    awaitingWifi: {
      on: {
        CHECK_NETWORK: { target: 'confirmingNetwork' },
        // The saved row stays as it is: a continuation resumes on a later open.
        LEAVE_WAITING: { target: 'selecting' },
      },
    },
    cellularConfirm: {
      on: {
        CELLULAR_CONFIRM: { target: 'downloading' },
        CELLULAR_CANCEL: [
          {
            // Declining a continuation keeps the download and its progress.
            guard: ({ context }) => context.continuation,
            target: 'paused',
            actions: assign({ pausedReason: 'restored' as const, idlePause: true }),
          },
          { target: 'selecting' },
        ],
        // Only continuations re-pause here: a fresh pick's prompt just stays up
        // (nothing downloads until the user taps), unlike confirmingNetwork,
        // where a late wifi result could start a download while backgrounded.
        APP_BACKGROUND: {
          guard: ({ context }) => context.continuation,
          target: 'paused',
          actions: assign({ pausedReason: 'background' as const, idlePause: true }),
        },
      },
    },
    downloading: {
      entry: [
        // The network check is over once a download starts; nothing reads the
        // flag later, and a stale true would send a later fresh pick's Cancel to paused.
        assign({ pausedReason: null, idlePause: false, continuation: false }),
        ({ context }) => {
          void context.api.persistDownloadState({
            modelId: context.modelId,
            status: 'downloading',
            pauseState: null,
          });
        },
      ],
      invoke: {
        src: 'runDownload',
        input: ({ context }) => ({
          api: context.api,
          model: getCuratedModel(context.modelId as CuratedModelId),
          pauseState: context.pauseState,
        }),
      },
      on: {
        DOWNLOAD_PROGRESS: {
          actions: assign({
            progress: ({ event }) => ({ bytesWritten: event.bytesWritten, totalBytes: event.totalBytes }),
          }),
        },
        // The resume data that got us here is spent: a later failure must not
        // RETRY by resuming from it.
        DOWNLOAD_COMPLETE: { target: 'verifying', actions: assign({ pauseState: null }) },
        PAUSE: { target: 'paused', actions: assign({ pausedReason: 'user' }) },
        APP_BACKGROUND: { target: 'paused', actions: assign({ pausedReason: 'background' }) },
        FAIL: {
          target: 'failed',
          actions: [
            // Stale resume data must not be retried: drop it so RETRY starts clean.
            assign({ error: ({ event }) => ({ code: event.code, message: event.message }), pauseState: null }),
            ({ context, event }) => {
              if (event.code === 'disk-full' && context.modelId) {
                context.api.deletePartialFile(getCuratedModel(context.modelId).filename);
              }
            },
          ],
        },
      },
    },
    paused: {
      invoke: {
        src: 'pauseTask',
        input: ({ context }) => ({
          api: context.api,
          modelId: context.modelId,
          pausedReason: context.pausedReason,
          pauseState: context.pauseState,
          idlePause: context.idlePause,
          continuation: context.continuation,
        }),
        onDone: { actions: assign({ pauseState: ({ event }) => event.output }) },
        onError: {
          target: 'failed',
          actions: assign({
            error: { code: 'unknown' as const, message: 'Could not pause the download. Try again.' },
          }),
        },
      },
      on: {
        // Resume asks first on cellular, like every continuation.
        RESUME: { target: 'confirmingNetwork', actions: assign({ continuation: true }) },
        APP_FOREGROUND: {
          guard: ({ context }) => context.pausedReason === 'background',
          target: 'confirmingNetwork',
          // A pause from a live download (idlePause false) is a continuation; a fresh
          // pick paused during its network check keeps continuation false; restored/held
          // rows already carry true (set at restore/re-pick).
          actions: assign({ continuation: ({ context }) => context.continuation || !context.idlePause }),
        },
      },
    },
    verifying: {
      invoke: {
        src: 'verifyTask',
        input: ({ context }) => ({
          api: context.api,
          model: getCuratedModel(context.modelId as CuratedModelId),
        }),
        onDone: [
          { guard: ({ event }) => event.output === true, target: 'smokeTest' },
          {
            target: 'failed',
            actions: [
              ({ context }) =>
                context.api.deletePartialFile(getCuratedModel(context.modelId as CuratedModelId).filename),
              assign({
                error: {
                  code: 'verify' as const,
                  message: 'Downloaded file size did not match the expected size.',
                },
              }),
            ],
          },
        ],
        onError: {
          target: 'failed',
          actions: assign({
            error: { code: 'verify' as const, message: 'Could not check the downloaded file. Try again.' },
          }),
        },
      },
    },
    smokeTest: {
      invoke: {
        src: 'smokeTestTask',
        input: ({ context }) => ({
          api: context.api,
          model: getCuratedModel(context.modelId as CuratedModelId),
        }),
        // The task itself commits the model (or records the failure), so the
        // outcome lands even if the hub is closed mid-test.
        onDone: [
          { guard: ({ event }) => event.output.ok === true, target: 'complete' },
          { target: 'smokeFailed' },
        ],
        onError: [
          {
            guard: ({ event }) => event.error instanceof ModelCommitError,
            target: 'failed',
            actions: assign({
              error: {
                code: 'commit' as const,
                message: 'The model works, but it could not be saved as your model. Try again.',
              },
            }),
          },
          { target: 'smokeFailed' },
        ],
      },
    },
    smokeFailed: {
      entry: [
        assign({
          error: ({ context }) => {
            const model = getCuratedModel(context.modelId as CuratedModelId);
            return {
              code: 'smoke' as const,
              message: smokeFailureMessage(
                model.displayName,
                context.smokeKilled || context.api.isLowMemoryFor(model),
              ),
            };
          },
        }),
        ({ context }) => {
          void context.api
            .persistDownloadState({
              modelId: context.modelId,
              status: 'smoke-failed',
              pauseState: null,
            })
            .catch(() => undefined);
        },
      ],
      on: {
        RETRY: { target: 'verifying', actions: assign({ error: null, smokeKilled: false }) },
        CHOOSE_ANOTHER: {
          target: 'selecting',
          actions: [
            ({ context }) => {
              // Never delete the installed, working model's file.
              if (context.modelId && context.modelId !== context.currentModelId) {
                context.api.deletePartialFile(getCuratedModel(context.modelId).filename);
              }
              void context.api.clearDownloadState().catch(() => undefined);
            },
            assign({ modelId: null, error: null, smokeKilled: false }),
          ],
        },
      },
    },
    complete: { type: 'final' },
    customImport: {
      on: {
        IMPORT_SMOKE_OK: {
          target: 'complete',
          actions: ({ context, event }) => {
            if (event.retirePath) void context.api.deleteModelFile(event.retirePath);
            // A saved row for an abandoned curated download must not outlive the import.
            void context.api.clearDownloadState().catch(() => undefined);
          },
        },
        IMPORT_FAILED: {
          target: 'selecting',
          actions: assign({ error: ({ event }) => ({ code: 'smoke' as const, message: event.message }) }),
        },
      },
    },
    failed: {
      entry: ({ context }) => {
        void context.api.persistDownloadState({
          modelId: context.modelId,
          status: 'failed',
          pauseState: context.pauseState,
        });
      },
      on: {
        RETRY: [
          {
            guard: ({ context }) => context.error?.code === 'disk-full',
            target: 'selecting',
            actions: assign({ modelId: null, pauseState: null, error: null, continuation: false }),
          },
          {
            guard: ({ context }) => context.pauseState !== null,
            target: 'confirmingNetwork',
            actions: assign({ continuation: true }),
          },
          { target: 'selecting', actions: assign({ continuation: false }) },
        ],
      },
    },
  },
});
