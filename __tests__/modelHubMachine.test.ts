import { createActor, waitFor } from 'xstate';
import {
  modelHubMachine,
  smokeFailureMessage,
  smokeTestSettled,
} from '@/machines/modelHubMachine';
import type { CuratedModel } from '@/catalog/modelManifest';
import { makeHubApi } from './helpers/hubApi';

const fastLight: CuratedModel = {
  id: 'fast-light',
  displayName: 'Fast & Light',
  tagline: 't',
  sizeLabel: '~2.3 GB',
  sizeBytes: 2393231072,
  hfUrl: 'https://huggingface.co/x/resolve/main/f.gguf',
  filename: 'f.gguf',
  llamaConfig: { contextSize: 4096 },
  deviceHint: 'all',
};

const makeApi = makeHubApi;

/** The layout loads the controller from the saved row before it sends RESTORE_DOWNLOAD. */
async function restoreInto(
  api: ReturnType<typeof makeHubApi>,
  actor: { send: (e: never) => void },
  event: { type: 'RESTORE_DOWNLOAD'; modelId: string; status: string; pauseState: unknown },
): Promise<void> {
  api.seedRow({ modelId: event.modelId, status: event.status, pauseState: event.pauseState } as never);
  await api.downloads.load();
  actor.send(event as never);
}

/** Polls a condition xstate's waitFor cannot see (mock calls emit no snapshot). */
async function until(check: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('until: condition not met');
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe('modelHubMachine', () => {
  it('happy path: select -> wifi -> download -> verify -> smoke -> complete', async () => {
    const api = makeApi();
    const actor = createActor(modelHubMachine, { input: { api } }).start();
    actor.send({ type: 'SELECT_MODEL', modelId: 'fast-light' });
    await waitFor(actor, (s) => s.matches('complete'), { timeout: 3000 });
    expect(api.setModelPath).toHaveBeenCalledWith(expect.objectContaining({ id: 'fast-light' }));
    expect(api.clearDownloadState).toHaveBeenCalled();
    actor.stop();
  });

  it('routes to cellularConfirm on cellular and proceeds only after CELLULAR_CONFIRM', async () => {
    const api = makeApi({ checkNetwork: jest.fn(async () => 'cellular' as const) });
    const actor = createActor(modelHubMachine, { input: { api } }).start();
    actor.send({ type: 'SELECT_MODEL', modelId: 'fast-light' });
    await waitFor(actor, (s) => s.matches('cellularConfirm'), { timeout: 3000 });
    actor.send({ type: 'CELLULAR_CONFIRM' });
    await waitFor(actor, (s) => s.matches('complete'), { timeout: 3000 });
    actor.stop();
  });

  it('routes to awaitingWifi when offline, and re-checks on CHECK_NETWORK', async () => {
    const checkNetwork = jest
      .fn()
      .mockResolvedValueOnce('offline')
      .mockResolvedValueOnce('wifi');
    const api = makeApi({ checkNetwork });
    const actor = createActor(modelHubMachine, { input: { api } }).start();
    actor.send({ type: 'SELECT_MODEL', modelId: 'fast-light' });
    await waitFor(actor, (s) => s.matches('awaitingWifi'), { timeout: 3000 });
    actor.send({ type: 'CHECK_NETWORK' });
    await waitFor(actor, (s) => s.matches('complete'), { timeout: 3000 });
    actor.stop();
  });

  it('tracks DOWNLOAD_PROGRESS events while downloading', async () => {
    let progressCb: ((p: { bytesWritten: number; totalBytes: number }) => void) | undefined;
    const api = makeApi({
      startDownload: jest.fn(async (_model, onProgress) => {
        progressCb = onProgress;
        await new Promise((resolve) => setTimeout(resolve, 10));
        return true;
      }),
    });
    const actor = createActor(modelHubMachine, { input: { api } }).start();
    actor.send({ type: 'SELECT_MODEL', modelId: 'fast-light' });
    await waitFor(actor, () => progressCb !== undefined, { timeout: 3000 });
    progressCb!({ bytesWritten: 100, totalBytes: 200 });
    await waitFor(actor, (s) => s.context.progress.bytesWritten === 100, { timeout: 3000 });
    actor.stop();
  });

  it('coerces BigInt progress values to numbers before storing them', async () => {
    // SDK 58 delivers Int64 progress fields as BigInt at runtime; the render
    // layer does plain number arithmetic on these, so the machine must never
    // hold BigInts in context (defense in depth behind the service boundary).
    let progressCb: ((p: { bytesWritten: unknown; totalBytes: unknown }) => void) | undefined;
    const api = makeApi({
      startDownload: jest.fn(async (_model, onProgress) => {
        progressCb = onProgress as typeof progressCb;
        await new Promise((resolve) => setTimeout(resolve, 10));
        return true;
      }),
    });
    const actor = createActor(modelHubMachine, { input: { api } }).start();
    actor.send({ type: 'SELECT_MODEL', modelId: 'fast-light' });
    await waitFor(actor, () => progressCb !== undefined, { timeout: 3000 });
    progressCb!({ bytesWritten: 100n, totalBytes: 200n });
    await waitFor(actor, (s) => s.context.progress.bytesWritten === 100, { timeout: 3000 });
    expect(typeof actor.getSnapshot().context.progress.bytesWritten).toBe('number');
    expect(typeof actor.getSnapshot().context.progress.totalBytes).toBe('number');
    actor.stop();
  });

  it('manual PAUSE then RESUME preserves pauseState and resumes the same download', async () => {
    const api = makeApi({
      startDownload: jest.fn(async () => new Promise<boolean>(() => undefined)),
    });
    const actor = createActor(modelHubMachine, { input: { api } }).start();
    actor.send({ type: 'SELECT_MODEL', modelId: 'fast-light' });
    await waitFor(actor, (s) => s.matches('downloading'), { timeout: 3000 });
    actor.send({ type: 'PAUSE' });
    await waitFor(actor, (s) => s.matches('paused') && s.context.pauseState !== null, { timeout: 3000 });
    expect(actor.getSnapshot().context.pausedReason).toBe('user');
    actor.send({ type: 'RESUME' });
    await waitFor(actor, (s) => s.matches('downloading'), { timeout: 3000 });
    await until(() => (api.resumeDownload as jest.Mock).mock.calls.length > 0);
    expect(api.resumeDownload).toHaveBeenCalledWith(
      expect.objectContaining({ resumeData: 'rd' }),
      expect.any(Function),
    );
    actor.stop();
  });

  it('APP_BACKGROUND pauses and APP_FOREGROUND auto-resumes (background reason)', async () => {
    const api = makeApi({
      startDownload: jest.fn(async () => new Promise<boolean>(() => undefined)),
    });
    const actor = createActor(modelHubMachine, { input: { api } }).start();
    actor.send({ type: 'SELECT_MODEL', modelId: 'fast-light' });
    await waitFor(actor, (s) => s.matches('downloading'), { timeout: 3000 });
    actor.send({ type: 'APP_BACKGROUND' });
    await waitFor(actor, (s) => s.matches('paused'), { timeout: 3000 });
    expect(actor.getSnapshot().context.pausedReason).toBe('background');
    actor.send({ type: 'APP_FOREGROUND' });
    await waitFor(actor, (s) => s.matches('downloading'), { timeout: 3000 });
    actor.stop();
  });

  it('APP_FOREGROUND does NOT auto-resume a manually-paused download', async () => {
    const api = makeApi({
      startDownload: jest.fn(async () => new Promise<boolean>(() => undefined)),
    });
    const actor = createActor(modelHubMachine, { input: { api } }).start();
    actor.send({ type: 'SELECT_MODEL', modelId: 'fast-light' });
    await waitFor(actor, (s) => s.matches('downloading'), { timeout: 3000 });
    actor.send({ type: 'PAUSE' });
    await waitFor(actor, (s) => s.matches('paused'), { timeout: 3000 });
    actor.send({ type: 'APP_FOREGROUND' });
    expect(actor.getSnapshot().matches('paused')).toBe(true);
    actor.stop();
  });

  it('byte mismatch on verify deletes the partial file and goes to failed', async () => {
    const api = makeApi({ verifyDownload: jest.fn(() => false) });
    const actor = createActor(modelHubMachine, { input: { api } }).start();
    actor.send({ type: 'SELECT_MODEL', modelId: 'fast-light' });
    await waitFor(actor, (s) => s.matches('failed'), { timeout: 3000 });
    expect(api.deletePartialFile).toHaveBeenCalledWith('qwen3-4b-instruct-2507-q4_0.gguf');
    expect(actor.getSnapshot().context.error?.code).toBe('verify');
    actor.stop();
  });

  it('smoke test failure goes to smokeFailed with a smoke error', async () => {
    const api = makeApi({ runSmokeTest: jest.fn(async () => ({ ok: false })) });
    const actor = createActor(modelHubMachine, { input: { api } }).start();
    actor.send({ type: 'SELECT_MODEL', modelId: 'fast-light' });
    await waitFor(actor, (s) => s.matches('smokeFailed'), { timeout: 3000 });
    expect(actor.getSnapshot().context.error?.code).toBe('smoke');
    actor.stop();
  });

  describe('existing file, smoke marker, smokeFailed', () => {
    const start = (api: ModelHubApi) => createActor(modelHubMachine, { input: { api } }).start();
    const lastStatus = (api: ModelHubApi) => {
      const calls = (api.persistDownloadState as jest.Mock).mock.calls;
      return calls.length ? calls[calls.length - 1][0].status : undefined;
    };

    it('reuses a complete file on select', async () => {
      const api = makeApi({ verifyDownload: jest.fn(() => true) });
      const actor = start(api);
      actor.send({ type: 'SELECT_MODEL', modelId: 'fast-light' });
      await waitFor(actor, (s) => s.matches('complete'), { timeout: 3000 });
      expect(api.startDownload).not.toHaveBeenCalled();
      expect(api.checkNetwork).not.toHaveBeenCalled();
      expect(api.deleteOrphanedModelFiles).toHaveBeenCalledWith('fast-light');
      actor.stop();
    });

    it('reuses a complete file on restore', async () => {
      const api = makeApi({ verifyDownload: jest.fn(() => true) });
      const actor = start(api);
      await restoreInto(api, actor, { type: 'RESTORE_DOWNLOAD', modelId: 'fast-light', status: 'downloading', pauseState: null });
      await waitFor(actor, (s) => s.matches('complete'), { timeout: 3000 });
      expect(api.startDownload).not.toHaveBeenCalled();
      expect(api.checkNetwork).not.toHaveBeenCalled();
      actor.stop();
    });

    it('no file on select goes through the network check and downloads', async () => {
      const api = makeApi();
      const actor = start(api);
      actor.send({ type: 'SELECT_MODEL', modelId: 'fast-light' });
      await waitFor(actor, (s) => s.matches('complete'), { timeout: 3000 });
      expect(api.checkNetwork).toHaveBeenCalled();
      expect(api.startDownload).toHaveBeenCalled();
      expect(api.deletePartialFile).not.toHaveBeenCalled();
      actor.stop();
    });

    it('no file on restore goes through the network check, then downloads on Wi-Fi with no prompt', async () => {
      const api = makeApi();
      const actor = start(api);
      await restoreInto(api, actor, { type: 'RESTORE_DOWNLOAD', modelId: 'fast-light', status: 'downloading', pauseState: null });
      await waitFor(actor, (s) => s.matches('complete'), { timeout: 3000 });
      expect(api.checkNetwork).toHaveBeenCalled();
      expect(api.startDownload).toHaveBeenCalled();
      actor.stop();
    });

    it('treats a throwing verify in checkingExisting as no file', async () => {
      const verifyDownload = jest
        .fn()
        .mockImplementationOnce(() => {
          throw new Error('boom');
        })
        .mockReturnValue(true);
      const api = makeApi({ verifyDownload });
      const actor = start(api);
      actor.send({ type: 'SELECT_MODEL', modelId: 'fast-light' });
      await waitFor(actor, (s) => s.matches('complete'), { timeout: 3000 });
      expect(api.startDownload).toHaveBeenCalled();
      expect(api.deletePartialFile).not.toHaveBeenCalled();
      actor.stop();
    });

    it('does not call runSmokeTest until the smoke-testing marker write finishes', async () => {
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const persistDownloadState = jest.fn(async (record: { status: string }) => {
        if (record.status === 'smoke-testing') await gate;
      });
      const api = makeApi({ persistDownloadState });
      const actor = start(api);
      actor.send({ type: 'SELECT_MODEL', modelId: 'fast-light' });
      await until(() => persistDownloadState.mock.calls.some((c) => c[0].status === 'smoke-testing'));
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(api.runSmokeTest).not.toHaveBeenCalled();
      release();
      await waitFor(actor, (s) => s.matches('complete'), { timeout: 3000 });
      expect(api.runSmokeTest).toHaveBeenCalledTimes(1);
      actor.stop();
    });

    it('a rejecting smoke test reaches smokeFailed and keeps the file', async () => {
      const api = makeApi({ runSmokeTest: jest.fn(async () => { throw new Error('x'); }) });
      const actor = start(api);
      actor.send({ type: 'SELECT_MODEL', modelId: 'fast-light' });
      await waitFor(actor, (s) => s.matches('smokeFailed'), { timeout: 3000 });
      expect(actor.getSnapshot().context.error?.code).toBe('smoke');
      await until(() => lastStatus(api) === 'smoke-failed');
      expect(lastStatus(api)).toBe('smoke-failed');
      expect(api.deletePartialFile).not.toHaveBeenCalled();
      actor.stop();
    });

    it('{ ok: false } persists smoke-failed and uses the copy by memory', async () => {
      for (const low of [false, true]) {
        const api = makeApi({
          runSmokeTest: jest.fn(async () => ({ ok: false })),
          isLowMemoryFor: jest.fn(() => low),
        });
        const actor = start(api);
        actor.send({ type: 'SELECT_MODEL', modelId: 'fast-light' });
        await waitFor(actor, (s) => s.matches('smokeFailed'), { timeout: 3000 });
        const message = actor.getSnapshot().context.error?.message;
        expect(message).toBe(smokeFailureMessage('Fast & Light', low));
        expect(message).not.toContain('Try Fast & Light');
        await until(() => lastStatus(api) === 'smoke-failed');
        expect(lastStatus(api)).toBe('smoke-failed');
        expect(api.deletePartialFile).not.toHaveBeenCalled();
        actor.stop();
      }
    });

    it('restoring smoke-testing goes to smokeFailed with the memory message', async () => {
      const api = makeApi();
      const actor = start(api);
      await restoreInto(api, actor, { type: 'RESTORE_DOWNLOAD', modelId: 'fast-light', status: 'smoke-testing', pauseState: null });
      await waitFor(actor, (s) => s.matches('smokeFailed'), { timeout: 3000 });
      expect(actor.getSnapshot().context.error?.code).toBe('smoke');
      expect(actor.getSnapshot().context.error?.message).toBe(smokeFailureMessage('Fast & Light', true));
      await until(() => lastStatus(api) === 'smoke-failed');
      expect(lastStatus(api)).toBe('smoke-failed');
      expect(api.deletePartialFile).not.toHaveBeenCalled();
      expect(api.runSmokeTest).not.toHaveBeenCalled();
      actor.stop();
    });

    it('restoring smoke-failed does not run the smoke test until RETRY, then completes', async () => {
      const api = makeApi({ verifyDownload: jest.fn(() => true) });
      const actor = start(api);
      await restoreInto(api, actor, { type: 'RESTORE_DOWNLOAD', modelId: 'fast-light', status: 'smoke-failed', pauseState: null });
      await waitFor(actor, (s) => s.matches('smokeFailed'), { timeout: 3000 });
      expect(api.runSmokeTest).not.toHaveBeenCalled();
      actor.send({ type: 'RETRY' });
      await waitFor(actor, (s) => s.matches('complete'), { timeout: 3000 });
      expect(api.runSmokeTest).toHaveBeenCalledTimes(1);
      expect(api.startDownload).not.toHaveBeenCalled();
      actor.stop();
    });

    it('RETRY after the file is gone fails with verify and does not smoke test', async () => {
      const api = makeApi({ verifyDownload: jest.fn(() => false) });
      const actor = start(api);
      await restoreInto(api, actor, { type: 'RESTORE_DOWNLOAD', modelId: 'fast-light', status: 'smoke-failed', pauseState: null });
      await waitFor(actor, (s) => s.matches('smokeFailed'), { timeout: 3000 });
      actor.send({ type: 'RETRY' });
      await waitFor(actor, (s) => s.matches('failed'), { timeout: 3000 });
      expect(actor.getSnapshot().context.error?.code).toBe('verify');
      await until(() => lastStatus(api) === 'failed');
      expect(lastStatus(api)).toBe('failed');
      expect(api.runSmokeTest).not.toHaveBeenCalled();
      actor.stop();
    });

    it('CHOOSE_ANOTHER deletes the file, clears state and returns to selecting', async () => {
      const api = makeApi();
      const actor = start(api);
      await restoreInto(api, actor, { type: 'RESTORE_DOWNLOAD', modelId: 'fast-light', status: 'smoke-failed', pauseState: null });
      await waitFor(actor, (s) => s.matches('smokeFailed'), { timeout: 3000 });
      actor.send({ type: 'CHOOSE_ANOTHER' });
      await waitFor(actor, (s) => s.matches('selecting'), { timeout: 3000 });
      expect(api.deletePartialFile).toHaveBeenCalledWith('qwen3-4b-instruct-2507-q4_0.gguf');
      await until(() => api.clearDownloadState.mock.calls.length > 0);
      expect(api.clearDownloadState).toHaveBeenCalled();
      expect(actor.getSnapshot().context.modelId).toBeNull();
      actor.stop();
    });

    it('CHOOSE_ANOTHER never deletes the file when the model is the current working one', async () => {
      const api = makeApi();
      const actor = createActor(modelHubMachine, {
        input: { api, currentModelId: 'fast-light' },
      }).start();
      await restoreInto(api, actor, { type: 'RESTORE_DOWNLOAD', modelId: 'fast-light', status: 'smoke-testing', pauseState: null });
      await waitFor(actor, (s) => s.matches('smokeFailed'), { timeout: 3000 });
      actor.send({ type: 'CHOOSE_ANOTHER' });
      await waitFor(actor, (s) => s.matches('selecting'), { timeout: 3000 });
      expect(api.deletePartialFile).not.toHaveBeenCalled();
      await until(() => api.clearDownloadState.mock.calls.length > 0);
      expect(api.clearDownloadState).toHaveBeenCalled();
      expect(actor.getSnapshot().context.modelId).toBeNull();
      actor.stop();
    });
  });

  it('completes, and clears the download state, only after the model identity write has finished', async () => {
    let finishSetPath!: () => void;
    const api = makeApi({
      setModelPath: jest.fn(() => new Promise<void>((r) => { finishSetPath = r; })),
    });
    const actor = createActor(modelHubMachine, { input: { api } }).start();
    actor.send({ type: 'SELECT_MODEL', modelId: 'fast-light' });
    await until(() => (api.setModelPath as jest.Mock).mock.calls.length > 0);
    expect(actor.getSnapshot().matches('smokeTest')).toBe(true);
    expect(api.clearDownloadState).not.toHaveBeenCalled();
    finishSetPath();
    await waitFor(actor, (s) => s.matches('complete'), { timeout: 3000 });
    expect(api.clearDownloadState).toHaveBeenCalled();
    actor.stop();
  });

  it('a failed identity write goes to failed (commit), not to an out-of-memory smoke failure', async () => {
    const api = makeApi({ setModelPath: jest.fn(async () => { throw new Error('disk I/O'); }) });
    const actor = createActor(modelHubMachine, { input: { api } }).start();
    actor.send({ type: 'SELECT_MODEL', modelId: 'fast-light' });
    await waitFor(actor, (s) => s.matches('failed'), { timeout: 3000 });
    expect(actor.getSnapshot().context.error?.code).toBe('commit');
    const calls = (api.persistDownloadState as jest.Mock).mock.calls;
    expect(calls[calls.length - 1][0].status).toBe('failed');
    expect(api.clearDownloadState).not.toHaveBeenCalled();
    actor.stop();
  });

  it('a smoke test outlives a closed hub: it still commits, and smokeTestSettled waits for it', async () => {
    let finishSmoke!: (r: { ok: boolean }) => void;
    const api = makeApi({
      runSmokeTest: jest.fn(() => new Promise<{ ok: boolean }>((r) => { finishSmoke = r; })),
    });
    const actor = createActor(modelHubMachine, { input: { api } }).start();
    actor.send({ type: 'SELECT_MODEL', modelId: 'fast-light' });
    await waitFor(actor, (s) => s.matches('smokeTest'), { timeout: 3000 });
    await until(() => (api.runSmokeTest as jest.Mock).mock.calls.length > 0);
    actor.stop();

    let settled = false;
    const waiting = smokeTestSettled().then(() => { settled = true; });
    await new Promise((r) => setTimeout(r, 0));
    expect(settled).toBe(false);

    finishSmoke({ ok: true });
    await waiting;
    expect(api.setModelPath).toHaveBeenCalled();
    expect(api.clearDownloadState).toHaveBeenCalled();
  });

  it('a smoke failure after the hub closed records smoke-failed, never a stale smoke-testing marker', async () => {
    let finishSmoke!: (r: { ok: boolean }) => void;
    const api = makeApi({
      runSmokeTest: jest.fn(() => new Promise<{ ok: boolean }>((r) => { finishSmoke = r; })),
    });
    const actor = createActor(modelHubMachine, { input: { api } }).start();
    actor.send({ type: 'SELECT_MODEL', modelId: 'fast-light' });
    await until(() => (api.runSmokeTest as jest.Mock).mock.calls.length > 0);
    actor.stop();
    finishSmoke({ ok: false });
    await smokeTestSettled();
    const calls = (api.persistDownloadState as jest.Mock).mock.calls;
    expect(calls[calls.length - 1][0].status).toBe('smoke-failed');
    expect(api.setModelPath).not.toHaveBeenCalled();
  });

  it('a completed resumed download clears its spent resume data', async () => {
    const api = makeApi({
      startDownload: jest.fn(async () => new Promise<boolean>(() => undefined)),
      verifyDownload: jest.fn(() => false),
    });
    const actor = createActor(modelHubMachine, { input: { api } }).start();
    actor.send({ type: 'SELECT_MODEL', modelId: 'fast-light' });
    await waitFor(actor, (s) => s.matches('downloading'), { timeout: 3000 });
    actor.send({ type: 'PAUSE' });
    await waitFor(actor, (s) => s.matches('paused') && s.context.pauseState !== null, { timeout: 3000 });
    actor.send({ type: 'RESUME' });
    // Verify fails: RETRY must restart, not resume from spent data.
    await waitFor(actor, (s) => s.matches('failed'), { timeout: 3000 });
    expect(actor.getSnapshot().context.pauseState).toBeNull();
    actor.stop();
  });

  it('disk-full failure routes RETRY back to selecting (not downloading)', async () => {
    const api = makeApi({
      startDownload: jest.fn(async () => {
        throw new Error('NSFileWriteOutOfSpaceError');
      }),
    });
    const actor = createActor(modelHubMachine, { input: { api } }).start();
    actor.send({ type: 'SELECT_MODEL', modelId: 'fast-light' });
    await waitFor(actor, (s) => s.matches('failed'), { timeout: 3000 });
    expect(actor.getSnapshot().context.error?.code).toBe('disk-full');
    actor.send({ type: 'RETRY' });
    await waitFor(actor, (s) => s.matches('selecting'), { timeout: 3000 });
    actor.stop();
  });

  it('network failure routes RETRY back to downloading (resumable)', async () => {
    let attempt = 0;
    const api = makeApi({
      startDownload: jest.fn(async () => {
        attempt += 1;
        if (attempt === 1) throw new Error('The request failed because the network connection was lost');
        return true;
      }),
      pauseDownload: jest.fn(async () => ({ url: fastLight.hfUrl, fileUri: 'file:///f.gguf', isDirectory: false, resumeData: 'rd' })),
    });
    const actor = createActor(modelHubMachine, { input: { api } }).start();
    actor.send({ type: 'SELECT_MODEL', modelId: 'fast-light' });
    await waitFor(actor, (s) => s.matches('failed'), { timeout: 3000 });
    expect(actor.getSnapshot().context.error?.code).toBe('network');
    actor.send({ type: 'RETRY' });
    await waitFor(actor, (s) => s.matches('selecting') || s.matches('downloading') || s.matches('complete'), { timeout: 3000 });
    actor.stop();
  });

  it('unrecognized failures classify as unknown and keep the raw message', async () => {
    // Issue #91: any failure that is not provably disk-full or network used to
    // be reported as "check your connection", which misdirected users and hid
    // the real cause (e.g. the SDK 58 BigInt payload crash).
    const api = makeApi({
      startDownload: jest.fn(async () => {
        throw new Error('Cannot convert 100 to BigInt');
      }),
    });
    const actor = createActor(modelHubMachine, { input: { api } }).start();
    actor.send({ type: 'SELECT_MODEL', modelId: 'fast-light' });
    await waitFor(actor, (s) => s.matches('failed'), { timeout: 3000 });
    expect(actor.getSnapshot().context.error?.code).toBe('unknown');
    expect(actor.getSnapshot().context.error?.message).toBe('Cannot convert 100 to BigInt');
    // Only disk-full failures delete the partial file.
    expect(api.deletePartialFile).not.toHaveBeenCalled();
    actor.stop();
  });

  it('IMPORT_CUSTOM exits to customImport and IMPORT_SMOKE_OK completes onboarding', async () => {
    const api = makeApi();
    const actor = createActor(modelHubMachine, { input: { api } }).start();
    actor.send({ type: 'IMPORT_CUSTOM' });
    expect(actor.getSnapshot().matches('customImport')).toBe(true);
    actor.send({ type: 'IMPORT_SMOKE_OK' });
    expect(actor.getSnapshot().matches('complete')).toBe(true);
    actor.stop();
  });

  it('IMPORT_FAILED returns to selecting with an error message', async () => {
    const api = makeApi();
    const actor = createActor(modelHubMachine, { input: { api } }).start();
    actor.send({ type: 'IMPORT_CUSTOM' });
    actor.send({ type: 'IMPORT_FAILED', message: 'Could not load this file.' });
    expect(actor.getSnapshot().matches('selecting')).toBe(true);
    expect(actor.getSnapshot().context.error?.message).toBe('Could not load this file.');
    actor.stop();
  });

  it('SET_DISPLAY_NAME works from any state and does not block progress', async () => {
    const api = makeApi();
    const actor = createActor(modelHubMachine, { input: { api } }).start();
    actor.send({ type: 'SET_DISPLAY_NAME', displayName: 'My Journal' });
    expect(actor.getSnapshot().context.displayName).toBe('My Journal');
    actor.stop();
  });

  it('retires the current model before starting a new download', async () => {
    const api = makeApi();
    const actor = createActor(modelHubMachine, {
      input: { api, currentModelId: 'fast-light' },
    }).start();
    actor.send({ type: 'SELECT_MODEL', modelId: 'smarter-slower' });
    await waitFor(actor, (s) => s.matches('complete'), { timeout: 3000 });
    expect(api.retireCurrentModel).toHaveBeenCalledTimes(1);
    expect(api.setModelPath).toHaveBeenCalledWith(expect.objectContaining({ id: 'smarter-slower' }));
    actor.stop();
  });

  it('does not retire when the selected model is already installed', async () => {
    const api = makeApi();
    const actor = createActor(modelHubMachine, {
      input: { api, currentModelId: 'fast-light' },
    }).start();
    actor.send({ type: 'SELECT_MODEL', modelId: 'fast-light' });
    await waitFor(actor, (s) => s.matches('complete'), { timeout: 3000 });
    expect(api.retireCurrentModel).not.toHaveBeenCalled();
    actor.stop();
  });

  it('does not consult the network when retirement fails', async () => {
    const api = makeApi({ retireCurrentModel: jest.fn(async () => { throw new Error('locked'); }) });
    const actor = createActor(modelHubMachine, {
      input: { api, currentModelId: 'fast-light' },
    }).start();
    actor.send({ type: 'SELECT_MODEL', modelId: 'smarter-slower' });
    await waitFor(actor, (s) => s.matches('selecting') && s.context.error !== null, { timeout: 3000 });
    expect(api.checkNetwork).not.toHaveBeenCalled();
    expect(api.startDownload).not.toHaveBeenCalled();
    actor.stop();
  });

  it('clears currentModelId once the outgoing model has actually been retired', async () => {
    // The file is gone the moment retireTask resolves, so the id must not
    // survive into the states that can still fail — it would render the deleted
    // model as Current and block the user from re-selecting it.
    const api = makeApi({
      startDownload: jest.fn(async () => { throw new Error('fetch failed'); }),
    });
    const actor = createActor(modelHubMachine, {
      input: { api, currentModelId: 'fast-light' },
    }).start();
    actor.send({ type: 'SELECT_MODEL', modelId: 'smarter-slower' });
    await waitFor(actor, (s) => s.matches('failed'), { timeout: 3000 });
    expect(actor.getSnapshot().context.currentModelId).toBeNull();
    actor.send({ type: 'RETRY' });
    await waitFor(actor, (s) => s.matches('selecting'), { timeout: 3000 });
    expect(actor.getSnapshot().context.currentModelId).toBeNull();
    actor.stop();
  });

  it('keeps currentModelId when retirement itself fails', async () => {
    // The file is still on disk here, so the id is still true and the row must
    // stay disabled rather than inviting a doomed re-download.
    const api = makeApi({ retireCurrentModel: jest.fn(async () => { throw new Error('locked'); }) });
    const actor = createActor(modelHubMachine, {
      input: { api, currentModelId: 'fast-light' },
    }).start();
    actor.send({ type: 'SELECT_MODEL', modelId: 'smarter-slower' });
    await waitFor(actor, (s) => s.matches('selecting') && s.context.error !== null, { timeout: 3000 });
    expect(actor.getSnapshot().context.currentModelId).toBe('fast-light');
    expect(actor.getSnapshot().context.error?.message).toMatch(/nothing has changed/);
    actor.stop();
  });

  it('does not claim nothing changed when the file was retired but its identity was not cleared', async () => {
    // The file is gone; only the stored path and id outlived it. Telling the
    // user nothing has changed would be a lie about an irreversible action, and
    // currentModelId would go on rendering a deleted model as Current.
    const api = makeApi({ retireCurrentModel: jest.fn(async () => ({ identityCleared: false })) });
    const actor = createActor(modelHubMachine, {
      input: { api, currentModelId: 'fast-light' },
    }).start();
    actor.send({ type: 'SELECT_MODEL', modelId: 'smarter-slower' });
    await waitFor(actor, (s) => s.matches('selecting') && s.context.error !== null, { timeout: 3000 });
    expect(actor.getSnapshot().context.error?.code).toBe('retire');
    expect(actor.getSnapshot().context.error?.message).not.toMatch(/nothing has changed/);
    expect(actor.getSnapshot().context.error?.message).toMatch(/was removed/);
    expect(actor.getSnapshot().context.currentModelId).toBeNull();
    actor.stop();
  });

  it('lets a retry finish clearing the identity left stale by a retirement', async () => {
    // The second attempt finds no file to unlink (already gone) and only has to
    // clear the key, so it proceeds to the download the user wanted.
    let attempt = 0;
    const api = makeApi({
      retireCurrentModel: jest.fn(async () => {
        attempt += 1;
        return { identityCleared: attempt > 1 };
      }),
    });
    const actor = createActor(modelHubMachine, {
      input: { api, currentModelId: 'fast-light' },
    }).start();
    actor.send({ type: 'SELECT_MODEL', modelId: 'smarter-slower' });
    await waitFor(actor, (s) => s.matches('selecting') && s.context.error !== null, { timeout: 3000 });
    actor.send({ type: 'SELECT_MODEL', modelId: 'smarter-slower' });
    await waitFor(actor, (s) => s.matches('complete'), { timeout: 3000 });
    expect(api.setModelPath).toHaveBeenCalledWith(expect.objectContaining({ id: 'smarter-slower' }));
    actor.stop();
  });

  it('deletes the outgoing model file after a custom import succeeds', async () => {
    const api = makeApi();
    const actor = createActor(modelHubMachine, { input: { api } }).start();
    actor.send({ type: 'IMPORT_CUSTOM' });
    actor.send({ type: 'IMPORT_SMOKE_OK', retirePath: 'file:///old.gguf' });
    await waitFor(actor, (s) => s.matches('complete'), { timeout: 3000 });
    expect(api.deleteModelFile).toHaveBeenCalledWith('file:///old.gguf');
    actor.stop();
  });

  it('deletes nothing when there is no outgoing model', async () => {
    const api = makeApi();
    const actor = createActor(modelHubMachine, { input: { api } }).start();
    actor.send({ type: 'IMPORT_CUSTOM' });
    actor.send({ type: 'IMPORT_SMOKE_OK', retirePath: null });
    await waitFor(actor, (s) => s.matches('complete'), { timeout: 3000 });
    expect(api.deleteModelFile).not.toHaveBeenCalled();
    actor.stop();
  });

  describe('restore, pause and resume (B1, B2, B6)', () => {
    const record = { url: fastLight.hfUrl, fileUri: 'file:///f.gguf', isDirectory: false, resumeData: 'rd' };
    const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

    it('restored pause with resume data stays paused and RESUME resumes it', async () => {
      const api = makeApi({ verifyDownload: jest.fn(() => true) });
      const actor = createActor(modelHubMachine, { input: { api } }).start();
      await restoreInto(api, actor, { type: 'RESTORE_DOWNLOAD', modelId: 'fast-light', status: 'paused', pauseState: record });
      await tick();
      expect(actor.getSnapshot().matches('paused')).toBe(true);
      expect(actor.getSnapshot().context.pausedReason).toBe('restored');
      expect(api.pauseDownload).not.toHaveBeenCalled();
      expect(api.persistDownloadState).not.toHaveBeenCalledWith(expect.objectContaining({ status: 'paused' }));
      actor.send({ type: 'RESUME' });
      await waitFor(actor, (s) => s.matches('complete'), { timeout: 3000 });
      expect(api.resumeDownload).toHaveBeenCalledWith(record, expect.any(Function));
      actor.stop();
    });

    it('H9b: a finished restore goes straight to verifying; a bad file stops at the verify error', async () => {
      const api = makeApi({ verifyDownload: jest.fn(() => false) });
      const actor = createActor(modelHubMachine, { input: { api } }).start();
      actor.send({ type: 'RESTORE_DOWNLOAD', modelId: 'fast-light', status: 'downloading', pauseState: null, finished: true } as never);
      await waitFor(actor, (s) => s.matches('failed'), { timeout: 3000 });
      expect(actor.getSnapshot().context.error?.code).toBe('verify');
      expect(api.checkNetwork).not.toHaveBeenCalled();
      expect(api.deleteOrphanedModelFiles).not.toHaveBeenCalled();
      expect(api.deletePartialFile).toHaveBeenCalledTimes(1);
      expect(api.startDownload).not.toHaveBeenCalled();
      actor.stop();
    });

    it('restored pause with no pause state stays paused until RESUME starts fresh', async () => {
      const api = makeApi({ verifyDownload: jest.fn(() => true) });
      const actor = createActor(modelHubMachine, { input: { api } }).start();
      await restoreInto(api, actor, { type: 'RESTORE_DOWNLOAD', modelId: 'fast-light', status: 'paused', pauseState: null });
      await tick();
      expect(actor.getSnapshot().matches('paused')).toBe(true);
      expect(api.startDownload).not.toHaveBeenCalled();
      actor.send({ type: 'RESUME' });
      await waitFor(actor, (s) => s.matches('complete'), { timeout: 3000 });
      expect(api.startDownload).toHaveBeenCalledTimes(1);
      expect(api.resumeDownload).not.toHaveBeenCalled();
      actor.stop();
    });

    it('a pause that returns null resumes with a fresh start', async () => {
      const api = makeApi({
        pauseDownload: jest.fn(async () => null),
        startDownload: jest.fn(async () => {
          await tick();
          return true;
        }),
      });
      const actor = createActor(modelHubMachine, { input: { api } }).start();
      actor.send({ type: 'SELECT_MODEL', modelId: 'fast-light' });
      await waitFor(actor, (s) => s.matches('downloading'), { timeout: 3000 });
      actor.send({ type: 'PAUSE' });
      expect(actor.getSnapshot().matches('pausing')).toBe(true); // D4: not Paused until the pause settles
      await tick();
      expect(actor.getSnapshot().matches('paused')).toBe(true);
      actor.send({ type: 'RESUME' });
      await waitFor(actor, (s) => s.matches('complete'), { timeout: 3000 });
      expect(api.startDownload).toHaveBeenCalledTimes(2);
      expect(api.resumeDownload).not.toHaveBeenCalled();
      actor.stop();
    });

    it('stale resume data: a rejected resume fails, drops the pause state, and RETRY does not resume again', async () => {
      const api = makeApi({
        resumeDownload: jest.fn(async () => {
          throw new Error('no resumeData');
        }),
      });
      const actor = createActor(modelHubMachine, { input: { api } }).start();
      await restoreInto(api, actor, { type: 'RESTORE_DOWNLOAD', modelId: 'fast-light', status: 'paused', pauseState: record });
      actor.send({ type: 'RESUME' });
      await waitFor(actor, (s) => s.matches('failed'), { timeout: 3000 });
      expect(actor.getSnapshot().context.pauseState).toBeNull();
      actor.send({ type: 'RETRY' });
      await tick();
      expect(api.resumeDownload).toHaveBeenCalledTimes(1);
      actor.stop();
    });

    it('checkNetworkActor rejection returns to selecting with a banner, and SELECT_MODEL works again', async () => {
      const checkNetwork = jest
        .fn()
        .mockRejectedValueOnce(new Error('boom'))
        .mockResolvedValue('offline');
      const api = makeApi({ checkNetwork, verifyDownload: jest.fn(() => false) });
      const actor = createActor(modelHubMachine, { input: { api, currentModelId: 'fast-light' } }).start();
      actor.send({ type: 'SELECT_MODEL', modelId: 'fast-light' });
      await waitFor(actor, (s) => s.matches('selecting'), { timeout: 3000 });
      expect(actor.getSnapshot().status).toBe('active');
      expect(actor.getSnapshot().context.error).toEqual({
        code: 'network',
        message: 'Could not check your connection. Try again.',
      });
      actor.send({ type: 'SELECT_MODEL', modelId: 'fast-light' });
      await waitFor(actor, (s) => s.matches('awaitingWifi'), { timeout: 3000 });
      actor.stop();
    });

    it('pauseTask rejection lands in failed', async () => {
      const api = makeApi({
        pauseDownload: jest.fn(async () => {
          throw new Error('boom');
        }),
        startDownload: jest.fn(() => new Promise<boolean>(() => undefined)),
      });
      const actor = createActor(modelHubMachine, { input: { api } }).start();
      actor.send({ type: 'SELECT_MODEL', modelId: 'fast-light' });
      await waitFor(actor, (s) => s.matches('downloading'), { timeout: 3000 });
      actor.send({ type: 'PAUSE' });
      expect(actor.getSnapshot().matches('pausing')).toBe(true); // D4
      await waitFor(actor, (s) => s.matches('failed'), { timeout: 3000 });
      expect(actor.getSnapshot().status).toBe('active');
      expect(actor.getSnapshot().context.error).toEqual({
        code: 'unknown',
        message: 'Could not pause the download. Try again.',
      });
      actor.stop();
    });

    it('verifyTask rejection lands in failed', async () => {
      const api = makeApi({
        verifyDownload: jest.fn(() => {
          throw new Error('boom');
        }),
      });
      const actor = createActor(modelHubMachine, { input: { api } }).start();
      actor.send({ type: 'SELECT_MODEL', modelId: 'fast-light' });
      await waitFor(actor, (s) => s.matches('failed'), { timeout: 3000 });
      expect(actor.getSnapshot().status).toBe('active');
      expect(actor.getSnapshot().context.error).toEqual({
        code: 'verify',
        message: 'Could not check the downloaded file. Try again.',
      });
      actor.stop();
    });
  });

  describe('continued downloads ask before using cellular data (#124)', () => {
    const record = { url: fastLight.hfUrl, fileUri: 'file:///f.gguf', isDirectory: false, resumeData: 'rd' };
    const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

    it('restore after a kill on cellular shows cellularConfirm and downloads nothing until confirmed', async () => {
      const api = makeApi({ checkNetwork: jest.fn(async () => 'cellular' as const), verifyDownload: jest.fn(() => false) });
      const actor = createActor(modelHubMachine, { input: { api } }).start();
      await restoreInto(api, actor, { type: 'RESTORE_DOWNLOAD', modelId: 'fast-light', status: 'downloading', pauseState: record });
      await waitFor(actor, (s) => s.matches('cellularConfirm'), { timeout: 3000 });
      await tick();
      expect(api.startDownload).not.toHaveBeenCalled();
      expect(api.resumeDownload).not.toHaveBeenCalled();
      api.verifyDownload = jest.fn(() => true);
      actor.send({ type: 'CELLULAR_CONFIRM' });
      await waitFor(actor, (s) => s.matches('complete'), { timeout: 3000 });
      expect(api.resumeDownload).toHaveBeenCalledWith(record, expect.any(Function));
      expect(api.startDownload).not.toHaveBeenCalled();
      actor.stop();
    });

    it('restore on Wi-Fi resumes from the saved pause state with no prompt', async () => {
      const api = makeApi({ verifyDownload: jest.fn().mockReturnValueOnce(false).mockReturnValue(true) });
      const actor = createActor(modelHubMachine, { input: { api } }).start();
      const seen: string[] = [];
      actor.subscribe((s) => seen.push(String(s.value)));
      await restoreInto(api, actor, { type: 'RESTORE_DOWNLOAD', modelId: 'fast-light', status: 'downloading', pauseState: record });
      await waitFor(actor, (s) => s.matches('complete'), { timeout: 3000 });
      expect(seen).not.toContain('cellularConfirm');
      expect(api.resumeDownload).toHaveBeenCalledWith(record, expect.any(Function));
      expect(api.startDownload).not.toHaveBeenCalled();
      actor.stop();
    });

    async function backgrounded(network: 'wifi' | 'cellular') {
      const checkNetwork = jest.fn(async () => 'wifi' as const);
      const api = makeApi({
        checkNetwork,
        startDownload: jest.fn(async () => new Promise<boolean>(() => undefined)),
      });
      const actor = createActor(modelHubMachine, { input: { api } }).start();
      actor.send({ type: 'SELECT_MODEL', modelId: 'fast-light' });
      await waitFor(actor, (s) => s.matches('downloading'), { timeout: 3000 });
      actor.send({ type: 'APP_BACKGROUND' });
      await waitFor(actor, (s) => s.matches('paused'), { timeout: 3000 });
      await tick();
      checkNetwork.mockImplementation(async () => network);
      return { api, actor };
    }

    it('foreground resume on cellular shows cellularConfirm and does not resume', async () => {
      const { api, actor } = await backgrounded('cellular');
      actor.send({ type: 'APP_FOREGROUND' });
      await waitFor(actor, (s) => s.matches('cellularConfirm'), { timeout: 3000 });
      expect(api.resumeDownload).not.toHaveBeenCalled();
      actor.send({ type: 'CELLULAR_CONFIRM' });
      await waitFor(actor, (s) => s.matches('downloading'), { timeout: 3000 });
      await until(() => (api.resumeDownload as jest.Mock).mock.calls.length === 1);
      actor.stop();
    });

    it('foreground resume on Wi-Fi resumes with no prompt', async () => {
      const { api, actor } = await backgrounded('wifi');
      const checksBefore = (api.checkNetwork as jest.Mock).mock.calls.length;
      actor.send({ type: 'APP_FOREGROUND' });
      await waitFor(actor, (s) => s.matches('downloading'), { timeout: 3000 });
      await until(() => (api.resumeDownload as jest.Mock).mock.calls.length === 1);
      expect((api.checkNetwork as jest.Mock).mock.calls.length).toBe(checksBefore + 1);
      actor.stop();
    });

    it('foreground decline keeps the download paused with its resume data; Resume asks again on cellular', async () => {
      const { api, actor } = await backgrounded('cellular');
      actor.send({ type: 'APP_FOREGROUND' });
      await waitFor(actor, (s) => s.matches('cellularConfirm'), { timeout: 3000 });
      actor.send({ type: 'CELLULAR_CANCEL' });
      await waitFor(actor, (s) => s.matches('paused'), { timeout: 3000 });
      await tick();
      expect(actor.getSnapshot().context.pausedReason).toBe('restored');
      expect(actor.getSnapshot().context.pauseState).toEqual(expect.objectContaining({ resumeData: 'rd' }));
      expect(api.persistDownloadState).toHaveBeenLastCalledWith(
        expect.objectContaining({ status: 'paused', pauseState: expect.objectContaining({ resumeData: 'rd' }) }),
      );
      expect(api.resumeDownload).not.toHaveBeenCalled();
      actor.send({ type: 'RESUME' });
      await waitFor(actor, (s) => s.matches('cellularConfirm'), { timeout: 3000 });
      expect(api.resumeDownload).not.toHaveBeenCalled();
      actor.stop();
    });

    it('Resume on Wi-Fi resumes with no prompt', async () => {
      const api = makeApi({ verifyDownload: jest.fn(() => false) });
      const actor = createActor(modelHubMachine, { input: { api } }).start();
      await restoreInto(api, actor, { type: 'RESTORE_DOWNLOAD', modelId: 'fast-light', status: 'paused', pauseState: record });
      await waitFor(actor, (s) => s.matches('paused'), { timeout: 3000 });
      const seen: string[] = [];
      actor.subscribe((s) => seen.push(String(s.value)));
      actor.send({ type: 'RESUME' });
      await until(() => (api.resumeDownload as jest.Mock).mock.calls.length === 1);
      expect(seen).not.toContain('cellularConfirm');
      expect(api.resumeDownload).toHaveBeenCalledWith(record, expect.any(Function));
      actor.stop();
    });

    it('declining a fresh download still returns to selecting', async () => {
      const api = makeApi({ checkNetwork: jest.fn(async () => 'cellular' as const) });
      const actor = createActor(modelHubMachine, { input: { api } }).start();
      actor.send({ type: 'SELECT_MODEL', modelId: 'fast-light' });
      await waitFor(actor, (s) => s.matches('cellularConfirm'), { timeout: 3000 });
      actor.send({ type: 'CELLULAR_CANCEL' });
      await waitFor(actor, (s) => s.matches('selecting'), { timeout: 3000 });
      actor.stop();
    });

    it('declining a restore keeps it paused and persists the paused row with its pause state', async () => {
      const api = makeApi({ checkNetwork: jest.fn(async () => 'cellular' as const), verifyDownload: jest.fn(() => false) });
      const actor = createActor(modelHubMachine, { input: { api } }).start();
      await restoreInto(api, actor, { type: 'RESTORE_DOWNLOAD', modelId: 'fast-light', status: 'downloading', pauseState: record });
      await waitFor(actor, (s) => s.matches('cellularConfirm'), { timeout: 3000 });
      actor.send({ type: 'CELLULAR_CANCEL' });
      await waitFor(actor, (s) => s.matches('paused'), { timeout: 3000 });
      await tick();
      expect(actor.getSnapshot().context.pauseState).toEqual(record);
      expect(api.persistDownloadState).toHaveBeenCalledWith({ modelId: 'fast-light', status: 'paused', pauseState: record });
      actor.stop();
    });

    it('APP_BACKGROUND during the network check re-pauses; the next foreground re-checks', async () => {
      let release: (v: 'wifi') => void = () => undefined;
      const checkNetwork = jest.fn(() => new Promise<'wifi'>((r) => { release = r; }));
      const api = makeApi({ checkNetwork, verifyDownload: jest.fn(() => false) });
      const actor = createActor(modelHubMachine, { input: { api } }).start();
      await restoreInto(api, actor, { type: 'RESTORE_DOWNLOAD', modelId: 'fast-light', status: 'downloading', pauseState: record });
      await waitFor(actor, (s) => s.matches('confirmingNetwork'), { timeout: 3000 });
      actor.send({ type: 'APP_BACKGROUND' });
      await waitFor(actor, (s) => s.matches('paused'), { timeout: 3000 });
      await tick();
      expect(actor.getSnapshot().context.pausedReason).toBe('background');
      expect(actor.getSnapshot().context.pauseState).toEqual(record);
      expect(api.pauseDownload).not.toHaveBeenCalled();
      release('wifi');
      await tick();
      expect(api.resumeDownload).not.toHaveBeenCalled();
      actor.send({ type: 'APP_FOREGROUND' });
      await waitFor(actor, (s) => s.matches('confirmingNetwork'), { timeout: 3000 });
      expect(checkNetwork).toHaveBeenCalledTimes(2);
      actor.stop();
    });

    it('APP_BACKGROUND during a fresh start network check does not start the download', async () => {
      let release: (v: 'wifi') => void = () => undefined;
      const checkNetwork = jest.fn(() => new Promise<'wifi'>((r) => { release = r; }));
      const api = makeApi({ checkNetwork });
      const actor = createActor(modelHubMachine, { input: { api } }).start();
      actor.send({ type: 'SELECT_MODEL', modelId: 'fast-light' });
      await waitFor(actor, (s) => s.matches('confirmingNetwork'), { timeout: 3000 });
      actor.send({ type: 'APP_BACKGROUND' });
      await waitFor(actor, (s) => s.matches('paused'), { timeout: 3000 });
      release('wifi');
      await tick();
      expect(api.startDownload).not.toHaveBeenCalled();
      expect(api.resumeDownload).not.toHaveBeenCalled();
      expect(actor.getSnapshot().matches('paused')).toBe(true);
      expect(api.persistDownloadState).not.toHaveBeenCalledWith(expect.objectContaining({ status: 'paused' }));
      actor.stop();
    });

    it('fresh pick backgrounded during the check, foregrounded offline: LEAVE_WAITING persists no paused row', async () => {
      let release: (v: 'wifi') => void = () => undefined;
      let calls = 0;
      const checkNetwork = jest.fn(() => {
        calls += 1;
        return calls === 1 ? new Promise<'wifi'>((r) => { release = r; }) : Promise.resolve('offline' as const);
      });
      const api = makeApi({ checkNetwork, verifyDownload: jest.fn(() => false) });
      const actor = createActor(modelHubMachine, { input: { api } }).start();
      actor.send({ type: 'SELECT_MODEL', modelId: 'fast-light' });
      await waitFor(actor, (s) => s.matches('confirmingNetwork'), { timeout: 3000 });
      actor.send({ type: 'APP_BACKGROUND' });
      await waitFor(actor, (s) => s.matches('paused'), { timeout: 3000 });
      await tick();
      release('wifi');
      actor.send({ type: 'APP_FOREGROUND' });
      await waitFor(actor, (s) => s.matches('awaitingWifi'), { timeout: 3000 });
      actor.send({ type: 'LEAVE_WAITING' });
      await waitFor(actor, (s) => s.matches('selecting'), { timeout: 3000 });
      await tick();
      expect(api.persistDownloadState).not.toHaveBeenCalledWith(expect.objectContaining({ status: 'paused' }));
      actor.stop();
    });

    it('live download backgrounded (pauseDownload null), foregrounded on cellular: Cancel returns to paused', async () => {
      let net: 'wifi' | 'cellular' = 'wifi';
      const api = makeApi({
        checkNetwork: jest.fn(async () => net),
        pauseDownload: jest.fn(async () => null),
        startDownload: jest.fn(() => new Promise<boolean>(() => undefined)),
      });
      const actor = createActor(modelHubMachine, { input: { api } }).start();
      actor.send({ type: 'SELECT_MODEL', modelId: 'fast-light' });
      await waitFor(actor, (s) => s.matches('downloading'), { timeout: 3000 });
      actor.send({ type: 'APP_BACKGROUND' });
      await waitFor(actor, (s) => s.matches('paused'), { timeout: 3000 });
      await tick();
      net = 'cellular';
      actor.send({ type: 'APP_FOREGROUND' });
      await waitFor(actor, (s) => s.matches('cellularConfirm'), { timeout: 3000 });
      actor.send({ type: 'CELLULAR_CANCEL' });
      await waitFor(actor, (s) => s.matches('paused'), { timeout: 3000 });
      actor.stop();
    });

    it('foreground before pauseTask resolves, on cellular: the re-check waits for the pause, then Cancel returns to paused', async () => {
      // D4: `pausing` holds APP_FOREGROUND (resumeOnSettle) until the
      // controller settles the pause; only then does the network re-check run.
      let net: 'wifi' | 'cellular' = 'wifi';
      let releasePause: () => void = () => undefined;
      const api = makeApi({
        checkNetwork: jest.fn(async () => net),
        startDownload: jest.fn(() => new Promise<boolean>(() => undefined)),
        pauseDownload: jest.fn(
          () => new Promise<never>((r) => {
            releasePause = () => (r as (v: unknown) => void)({ url: fastLight.hfUrl, fileUri: 'file:///f.gguf', isDirectory: false, resumeData: 'rd' });
          }),
        ),
      });
      const actor = createActor(modelHubMachine, { input: { api } }).start();
      actor.send({ type: 'SELECT_MODEL', modelId: 'fast-light' });
      await waitFor(actor, (s) => s.matches('downloading'), { timeout: 3000 });
      actor.send({ type: 'APP_BACKGROUND' });
      net = 'cellular';
      actor.send({ type: 'APP_FOREGROUND' });
      await until(() => (api.pauseDownload as jest.Mock).mock.calls.length > 0);
      await tick();
      expect(actor.getSnapshot().matches('pausing')).toBe(true);
      releasePause();
      await waitFor(actor, (s) => s.matches('cellularConfirm'), { timeout: 3000 });
      expect(actor.getSnapshot().context.continuation).toBe(true);
      actor.send({ type: 'CELLULAR_CANCEL' });
      await waitFor(actor, (s) => s.matches('paused'), { timeout: 3000 });
      expect(actor.getSnapshot().context.pauseState).toEqual(expect.objectContaining({ resumeData: 'rd' }));
      actor.stop();
    });

    it('LEAVE_WAITING then re-selecting a held row without pause state stays a continuation', async () => {
      let net: 'offline' | 'cellular' = 'offline';
      const api = makeApi({ checkNetwork: jest.fn(async () => net), verifyDownload: jest.fn(() => false) });
      const actor = createActor(modelHubMachine, { input: { api } }).start();
      actor.send({ type: 'RESTORE_DOWNLOAD', modelId: 'fast-light', status: 'downloading', pauseState: null });
      await waitFor(actor, (s) => s.matches('awaitingWifi'), { timeout: 3000 });
      actor.send({ type: 'LEAVE_WAITING' });
      net = 'cellular';
      actor.send({ type: 'SELECT_MODEL', modelId: 'fast-light' });
      await waitFor(actor, (s) => s.matches('cellularConfirm'), { timeout: 3000 });
      actor.send({ type: 'CELLULAR_CANCEL' });
      await waitFor(actor, (s) => s.matches('paused'), { timeout: 3000 });
      actor.stop();
    });

    it('APP_BACKGROUND on the cellular prompt of a continuation re-pauses', async () => {
      const api = makeApi({ checkNetwork: jest.fn(async () => 'cellular' as const), verifyDownload: jest.fn(() => false) });
      const actor = createActor(modelHubMachine, { input: { api } }).start();
      await restoreInto(api, actor, { type: 'RESTORE_DOWNLOAD', modelId: 'fast-light', status: 'downloading', pauseState: record });
      await waitFor(actor, (s) => s.matches('cellularConfirm'), { timeout: 3000 });
      actor.send({ type: 'APP_BACKGROUND' });
      await waitFor(actor, (s) => s.matches('paused'), { timeout: 3000 });
      expect(actor.getSnapshot().context.pausedReason).toBe('background');
      actor.stop();
    });

    it('APP_BACKGROUND on the cellular prompt of a fresh pick stays in cellularConfirm and persists nothing', async () => {
      const api = makeApi({ checkNetwork: jest.fn(async () => 'cellular' as const) });
      const actor = createActor(modelHubMachine, { input: { api } }).start();
      actor.send({ type: 'SELECT_MODEL', modelId: 'fast-light' });
      await waitFor(actor, (s) => s.matches('cellularConfirm'), { timeout: 3000 });
      actor.send({ type: 'APP_BACKGROUND' });
      await new Promise((r) => setTimeout(r, 50));
      expect(actor.getSnapshot().matches('cellularConfirm')).toBe(true);
      expect(api.persistDownloadState).not.toHaveBeenCalled();
      actor.stop();
    });

    it('fail, RETRY, re-select on cellular: Cancel returns to selecting (stale continuation reset on RETRY to selecting; downloading.entry reset overlaps)', async () => {
      let net: 'wifi' | 'cellular' = 'wifi';
      const api = makeApi({
        checkNetwork: jest.fn(async () => net),
        verifyDownload: jest.fn(() => false),
        startDownload: jest.fn().mockRejectedValue(new Error('boom')),
      });
      const actor = createActor(modelHubMachine, { input: { api } }).start();
      actor.send({ type: 'RESTORE_DOWNLOAD', modelId: 'fast-light', status: 'downloading', pauseState: null });
      await waitFor(actor, (s) => s.matches('failed'), { timeout: 3000 });
      actor.send({ type: 'RETRY' });
      await waitFor(actor, (s) => s.matches('selecting'), { timeout: 3000 });
      net = 'cellular';
      actor.send({ type: 'SELECT_MODEL', modelId: 'fast-light' });
      await waitFor(actor, (s) => s.matches('cellularConfirm'), { timeout: 3000 });
      actor.send({ type: 'CELLULAR_CANCEL' });
      await waitFor(actor, (s) => s.matches('selecting'), { timeout: 3000 });
      actor.stop();
    });

    it('fresh pick backgrounded during the check, foregrounded on cellular: Cancel returns to selecting', async () => {
      let release: (v: 'wifi') => void = () => undefined;
      let calls = 0;
      const checkNetwork = jest.fn(() => {
        calls += 1;
        return calls === 1 ? new Promise<'wifi'>((r) => { release = r; }) : Promise.resolve('cellular' as const);
      });
      const api = makeApi({ checkNetwork, verifyDownload: jest.fn(() => false) });
      const actor = createActor(modelHubMachine, { input: { api } }).start();
      actor.send({ type: 'SELECT_MODEL', modelId: 'fast-light' });
      await waitFor(actor, (s) => s.matches('confirmingNetwork'), { timeout: 3000 });
      actor.send({ type: 'APP_BACKGROUND' });
      await waitFor(actor, (s) => s.matches('paused'), { timeout: 3000 });
      await tick();
      release('wifi');
      actor.send({ type: 'APP_FOREGROUND' });
      await waitFor(actor, (s) => s.matches('cellularConfirm'), { timeout: 3000 });
      actor.send({ type: 'CELLULAR_CANCEL' });
      await waitFor(actor, (s) => s.matches('selecting'), { timeout: 3000 });
      await tick();
      expect(api.persistDownloadState).not.toHaveBeenCalledWith(expect.objectContaining({ status: 'paused' }));
      actor.stop();
    });

    it('restore, smoke fails, RETRY verify fails, RETRY to selecting, re-pick on cellular: Cancel returns to selecting', async () => {
      const api = makeApi({
        checkNetwork: jest.fn(async () => 'cellular' as const),
        verifyDownload: jest.fn().mockReturnValueOnce(true).mockReturnValue(false),
        runSmokeTest: jest.fn(async () => ({ ok: false })),
      });
      const actor = createActor(modelHubMachine, { input: { api } }).start();
      actor.send({ type: 'RESTORE_DOWNLOAD', modelId: 'fast-light', status: 'downloading', pauseState: null });
      await waitFor(actor, (s) => s.matches('smokeFailed'), { timeout: 3000 });
      actor.send({ type: 'RETRY' });
      await waitFor(actor, (s) => s.matches('failed'), { timeout: 3000 });
      actor.send({ type: 'RETRY' });
      await waitFor(actor, (s) => s.matches('selecting'), { timeout: 3000 });
      actor.send({ type: 'SELECT_MODEL', modelId: 'fast-light' });
      await waitFor(actor, (s) => s.matches('cellularConfirm'), { timeout: 3000 });
      actor.send({ type: 'CELLULAR_CANCEL' });
      await waitFor(actor, (s) => s.matches('selecting'), { timeout: 3000 });
      await tick();
      expect(api.persistDownloadState).not.toHaveBeenCalledWith(expect.objectContaining({ status: 'paused' }));
      actor.stop();
    });

    it('restore offline: awaitingWifi has an exit to the list, and custom import is reachable', async () => {
      const api = makeApi({ checkNetwork: jest.fn(async () => 'offline' as const), verifyDownload: jest.fn(() => false) });
      const actor = createActor(modelHubMachine, { input: { api } }).start();
      await restoreInto(api, actor, { type: 'RESTORE_DOWNLOAD', modelId: 'fast-light', status: 'downloading', pauseState: record });
      await waitFor(actor, (s) => s.matches('awaitingWifi'), { timeout: 3000 });
      actor.send({ type: 'LEAVE_WAITING' });
      await waitFor(actor, (s) => s.matches('selecting'), { timeout: 3000 });
      // LEAVE_WAITING alone is "not now": the row is kept.
      expect(api.clearDownloadState).not.toHaveBeenCalled();
      actor.send({ type: 'IMPORT_CUSTOM' });
      expect(actor.getSnapshot().matches('customImport')).toBe(true);
      actor.stop();
    });

    it('LEAVE_WAITING then a successful custom import clears the abandoned row', async () => {
      const api = makeApi({ checkNetwork: jest.fn(async () => 'offline' as const), verifyDownload: jest.fn(() => false) });
      const actor = createActor(modelHubMachine, { input: { api } }).start();
      await restoreInto(api, actor, { type: 'RESTORE_DOWNLOAD', modelId: 'fast-light', status: 'downloading', pauseState: record });
      await waitFor(actor, (s) => s.matches('awaitingWifi'), { timeout: 3000 });
      actor.send({ type: 'LEAVE_WAITING' });
      actor.send({ type: 'IMPORT_CUSTOM' });
      expect(api.clearDownloadState).not.toHaveBeenCalled();
      actor.send({ type: 'IMPORT_SMOKE_OK' });
      expect(actor.getSnapshot().matches('complete')).toBe(true);
      await until(() => api.clearDownloadState.mock.calls.length > 0);
      expect(api.clearDownloadState).toHaveBeenCalledTimes(1);
      actor.stop();
    });

    it('H8: after a disk-full RETRY nulls the hub model, picking another model still abandons the controller record', async () => {
      // Opus r1 MINOR 2: the check must read the controller's record too, or the
      // held `failed` row for A survives and a later pause(B) throws WrongModelError.
      const api = makeApi({
        checkNetwork: jest.fn(async () => 'offline' as const),
        verifyDownload: jest.fn(() => false),
      });
      (api.checkNetwork as jest.Mock).mockResolvedValueOnce('wifi');
      api.startDownload.mockRejectedValueOnce(new Error('ENOSPC: no space left on device'));
      const actor = createActor(modelHubMachine, { input: { api } }).start();
      actor.send({ type: 'SELECT_MODEL', modelId: 'fast-light' });
      await waitFor(actor, (s) => s.matches('failed'), { timeout: 3000 });
      actor.send({ type: 'RETRY' });
      await waitFor(actor, (s) => s.matches('selecting'), { timeout: 3000 });
      expect(actor.getSnapshot().context.modelId).toBeNull();
      await until(() => api.downloads.snapshot().modelId === 'fast-light');
      api.clearDownloadState.mockClear();
      actor.send({ type: 'SELECT_MODEL', modelId: 'smarter-slower' });
      await until(() => api.clearDownloadState.mock.calls.length > 0);
      expect(api.clearDownloadState).toHaveBeenCalledTimes(1);
      actor.stop();
    });

    it('LEAVE_WAITING then picking a different model offline clears the abandoned row', async () => {
      const api = makeApi({ checkNetwork: jest.fn(async () => 'offline' as const), verifyDownload: jest.fn(() => false) });
      const actor = createActor(modelHubMachine, { input: { api } }).start();
      await restoreInto(api, actor, { type: 'RESTORE_DOWNLOAD', modelId: 'fast-light', status: 'downloading', pauseState: record });
      await waitFor(actor, (s) => s.matches('awaitingWifi'), { timeout: 3000 });
      actor.send({ type: 'LEAVE_WAITING' });
      expect(api.clearDownloadState).not.toHaveBeenCalled();
      actor.send({ type: 'SELECT_MODEL', modelId: 'smarter-slower' });
      await until(() => api.clearDownloadState.mock.calls.length > 0);
      expect(api.clearDownloadState).toHaveBeenCalledTimes(1);
      actor.stop();
    });

    it('LEAVE_WAITING then re-selecting the same model keeps the row', async () => {
      const api = makeApi({ checkNetwork: jest.fn(async () => 'offline' as const), verifyDownload: jest.fn(() => false) });
      const actor = createActor(modelHubMachine, { input: { api } }).start();
      await restoreInto(api, actor, { type: 'RESTORE_DOWNLOAD', modelId: 'fast-light', status: 'downloading', pauseState: record });
      await waitFor(actor, (s) => s.matches('awaitingWifi'), { timeout: 3000 });
      actor.send({ type: 'LEAVE_WAITING' });
      actor.send({ type: 'SELECT_MODEL', modelId: 'fast-light' });
      expect(api.clearDownloadState).not.toHaveBeenCalled();
      actor.stop();
    });

    it('a failed SELECT_MODEL row clear is warned, not silently discarded', async () => {
      // CodeRabbit minor (round 3): the fire-and-forget clear must follow the
      // codebase's best-effort pattern — swallow AND warn — so a failed clear
      // that leaves an abandoned row behind is at least visible in the logs.
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      const api = makeApi({
        checkNetwork: jest.fn(async () => 'offline' as const),
        clearDownloadState: jest.fn(async () => {
          throw new Error('db down');
        }),
      });
      const actor = createActor(modelHubMachine, { input: { api } }).start();
      actor.send({ type: 'RESTORE_DOWNLOAD', modelId: 'fast-light', status: 'downloading', pauseState: null });
      await waitFor(actor, (s) => s.matches('awaitingWifi'), { timeout: 3000 });
      // The clear fires on SELECT_MODEL from the list, not from awaitingWifi.
      actor.send({ type: 'LEAVE_WAITING' });
      await waitFor(actor, (s) => s.matches('selecting'), { timeout: 3000 });
      actor.send({ type: 'SELECT_MODEL', modelId: 'smarter-slower' });
      await until(() => warn.mock.calls.some((c) => String(c[0]).includes('clear the abandoned')));
      warn.mockRestore();
      actor.stop();
    });

    it('LEAVE_WAITING then re-selecting the same model resumes with its resume data', async () => {
      let net: 'offline' | 'wifi' = 'offline';
      const api = makeApi({ checkNetwork: jest.fn(async () => net) });
      const actor = createActor(modelHubMachine, { input: { api } }).start();
      await restoreInto(api, actor, { type: 'RESTORE_DOWNLOAD', modelId: 'fast-light', status: 'paused', pauseState: record });
      await waitFor(actor, (s) => s.matches('paused'), { timeout: 3000 });
      actor.send({ type: 'RESUME' });
      await waitFor(actor, (s) => s.matches('awaitingWifi'), { timeout: 3000 });
      actor.send({ type: 'LEAVE_WAITING' });
      net = 'wifi';
      actor.send({ type: 'SELECT_MODEL', modelId: 'fast-light' });
      await waitFor(actor, (s) => s.matches('complete'), { timeout: 3000 });
      expect(api.resumeDownload).toHaveBeenCalledWith(record, expect.any(Function));
      expect(api.startDownload).not.toHaveBeenCalled();
      actor.stop();
    });

    it('RETRY from failed with a pause state re-checks the network; declining pauses it', async () => {
      // D1: a failed row write no longer moves the hub, so `failed` is reached
      // through a pause-failed result (the pause rejects while the resumed
      // transfer is active, which keeps the pause state).
      const api = makeApi({
        pauseDownload: jest.fn(async () => {
          throw new Error('pause failed');
        }),
        resumeDownload: jest.fn(() => new Promise<boolean>(() => undefined)),
        verifyDownload: jest.fn(() => false),
      });
      const actor = createActor(modelHubMachine, { input: { api } }).start();
      await restoreInto(api, actor, { type: 'RESTORE_DOWNLOAD', modelId: 'fast-light', status: 'paused', pauseState: record });
      actor.send({ type: 'RESUME' });
      await waitFor(actor, (s) => s.matches('downloading'), { timeout: 3000 });
      actor.send({ type: 'PAUSE' });
      await waitFor(actor, (s) => s.matches('failed'), { timeout: 3000 });
      expect(actor.getSnapshot().context.pauseState).toEqual(record);
      (api.checkNetwork as jest.Mock).mockResolvedValue('cellular');
      actor.send({ type: 'RETRY' });
      await waitFor(actor, (s) => s.matches('cellularConfirm'), { timeout: 3000 });
      actor.send({ type: 'CELLULAR_CANCEL' });
      await waitFor(actor, (s) => s.matches('paused'), { timeout: 3000 });
      expect(api.resumeDownload).toHaveBeenCalledTimes(1);
      actor.stop();
    });

    it('D1: a failed paused write does not move the hub; the next operation writes it again', async () => {
      let failPaused = true;
      const api = makeApi({
        checkNetwork: jest.fn(async () => 'cellular' as const),
        verifyDownload: jest.fn(() => false),
        persistDownloadState: jest.fn(async (row: { status: string }) => {
          if (failPaused && row.status === 'paused') throw new Error('write failed');
        }),
      });
      const actor = createActor(modelHubMachine, { input: { api } }).start();
      await restoreInto(api, actor, { type: 'RESTORE_DOWNLOAD', modelId: 'fast-light', status: 'downloading', pauseState: record });
      await waitFor(actor, (s) => s.matches('cellularConfirm'), { timeout: 3000 });
      actor.send({ type: 'CELLULAR_CANCEL' });
      await waitFor(actor, (s) => s.matches('paused'), { timeout: 3000 });
      expect(api.downloads.snapshot().rowSaved).toBe(false);
      failPaused = false;
      await api.downloads.load();
      expect(api.downloads.snapshot().rowSaved).toBe(true);
      expect(api.resumeDownload).not.toHaveBeenCalled();
      actor.stop();
    });

    it('a Pause after a cellular-declined resume really pauses the live download (PAUSE marks a continuation)', async () => {
      // Regression guard: downloading.entry resets continuation, so PAUSE must
      // set it again — without that a later Pause takes pauseTask's in-memory
      // fresh-pick path and never pauses the live download the Resume started.
      let net: 'wifi' | 'cellular' = 'cellular';
      const api = makeApi({
        checkNetwork: jest.fn(async () => net),
        verifyDownload: jest.fn(() => false),
        resumeDownload: jest.fn(() => new Promise<boolean>(() => undefined)),
      });
      const actor = createActor(modelHubMachine, { input: { api } }).start();
      await restoreInto(api, actor, { type: 'RESTORE_DOWNLOAD', modelId: 'fast-light', status: 'downloading', pauseState: record });
      await waitFor(actor, (s) => s.matches('cellularConfirm'), { timeout: 3000 });
      actor.send({ type: 'CELLULAR_CANCEL' });
      await waitFor(actor, (s) => s.matches('paused'), { timeout: 3000 });
      net = 'wifi';
      actor.send({ type: 'RESUME' });
      await waitFor(actor, (s) => s.matches('downloading'), { timeout: 3000 });
      actor.send({ type: 'PAUSE' });
      await waitFor(actor, (s) => s.matches('paused') && s.context.pauseState !== null, { timeout: 3000 });
      expect(api.pauseDownload).toHaveBeenCalled();
      expect(api.persistDownloadState).toHaveBeenLastCalledWith(
        expect.objectContaining({ status: 'paused', pauseState: expect.objectContaining({ resumeData: 'rd' }) }),
      );
      actor.stop();
    });

    it('a cellular decline after a manual RESUME keeps the row paused, not abandoned', async () => {
      // Regression guard for RESUME's continuation:true: a user Resume from a
      // held pause must count as a continuation — dropping the assign sends the
      // decline to selecting and silently abandons the download.
      let net: 'wifi' | 'cellular' = 'wifi';
      const api = makeApi({
        checkNetwork: jest.fn(async () => net),
        startDownload: jest.fn(() => new Promise<boolean>(() => undefined)),
      });
      const actor = createActor(modelHubMachine, { input: { api } }).start();
      actor.send({ type: 'SELECT_MODEL', modelId: 'fast-light' });
      await waitFor(actor, (s) => s.matches('downloading'), { timeout: 3000 });
      actor.send({ type: 'PAUSE' });
      await waitFor(actor, (s) => s.matches('paused') && s.context.pauseState !== null, { timeout: 3000 });
      net = 'cellular';
      actor.send({ type: 'RESUME' });
      await waitFor(actor, (s) => s.matches('cellularConfirm'), { timeout: 3000 });
      actor.send({ type: 'CELLULAR_CANCEL' });
      await waitFor(actor, (s) => s.matches('paused'), { timeout: 3000 });
      await tick();
      expect(api.persistDownloadState).toHaveBeenLastCalledWith(
        expect.objectContaining({ status: 'paused', pauseState: expect.objectContaining({ resumeData: 'rd' }) }),
      );
      actor.stop();
    });

    it('a decline after failed.RETRY keeps it paused even when the continuation flag was reset', async () => {
      // Regression guard for RETRY's continuation:true: reaching failed through
      // a pauseTask error leaves continuation false (downloading.entry cleared
      // it), so the assign on the RETRY branch is what makes a later decline
      // keep the download instead of abandoning it.
      let net: 'wifi' | 'cellular' = 'wifi';
      let pauseAttempts = 0;
      const api = makeApi({
        checkNetwork: jest.fn(async () => net),
        startDownload: jest.fn(() => new Promise<boolean>(() => undefined)),
        resumeDownload: jest.fn(() => new Promise<boolean>(() => undefined)),
        pauseDownload: jest.fn(() => {
          pauseAttempts += 1;
          return pauseAttempts === 1
            ? Promise.resolve({ url: fastLight.hfUrl, fileUri: 'file:///f.gguf', isDirectory: false, resumeData: 'rd' })
            : Promise.reject(new Error('pause failed'));
        }),
      });
      const actor = createActor(modelHubMachine, { input: { api } }).start();
      actor.send({ type: 'SELECT_MODEL', modelId: 'fast-light' });
      await waitFor(actor, (s) => s.matches('downloading'), { timeout: 3000 });
      actor.send({ type: 'PAUSE' });
      await waitFor(actor, (s) => s.matches('paused') && s.context.pauseState !== null, { timeout: 3000 });
      actor.send({ type: 'RESUME' });
      await waitFor(actor, (s) => s.matches('downloading'), { timeout: 3000 });
      actor.send({ type: 'PAUSE' });
      await waitFor(actor, (s) => s.matches('failed'), { timeout: 3000 });
      expect(actor.getSnapshot().context.pauseState).toEqual(expect.objectContaining({ resumeData: 'rd' }));
      net = 'cellular';
      actor.send({ type: 'RETRY' });
      await waitFor(actor, (s) => s.matches('cellularConfirm'), { timeout: 3000 });
      actor.send({ type: 'CELLULAR_CANCEL' });
      await waitFor(actor, (s) => s.matches('paused'), { timeout: 3000 });
      actor.stop();
    });
  });
});
