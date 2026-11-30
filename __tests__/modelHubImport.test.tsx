import { act, fireEvent, render, waitFor } from '@testing-library/react-native';

// Screens and ListRows call useTheme.
jest.mock('@/hooks/use-color-scheme', () => ({
  useColorScheme: () => 'light',
}));

const mockSend = jest.fn();
const mockClearRow = jest.fn();
const mockReadRow = jest.fn();
const mockRowSaved = { value: true };
jest.mock('@/hooks/useModelHub', () => ({
  useModelHub: () => ({
    send: mockSend,
    stateValue: 'customImport',
    abandonDownload: async () => {
      await mockClearRow();
      return { rowSaved: mockRowSaved.value };
    },
    readDownloadRow: async () => {
      const row = await mockReadRow();
      return typeof row === 'string' ? { modelId: row, status: 'paused' } : (row ?? null);
    },
  }),
}));

jest.mock('@/contexts/ModelHubCompletionContext', () => ({
  useModelHubCompletion: () => jest.fn(async () => undefined),
}));

const mockReplace = jest.fn();
const mockBack = jest.fn();
jest.mock('expo-router', () => ({
  useRouter: () => ({ replace: mockReplace, back: mockBack }),
}));

const mockPick = jest.fn();
jest.mock('expo-document-picker', () => ({
  getDocumentAsync: (...args: unknown[]) => mockPick(...args),
}));

// Just enough File to observe which path the copy lands on. copy() is async in
// Expo SDK 57 and the screen awaits it, so the mock resolves on a later tick
// rather than synchronously — that is what makes the ordering test meaningful.
const mockCopy = jest.fn();
const mockDelete = jest.fn();
const mockOrder: string[] = [];
jest.mock('expo-file-system', () => {
  class File {
    uri: string;
    exists = true;
    delete = () => mockDelete(this.uri);
    constructor(target: { uri: string } | string, name?: string) {
      this.uri = name === undefined ? String(target) : `${(target as { uri: string }).uri}/${name}`;
    }
    copy(dest: File) {
      mockCopy(this.uri, dest.uri);
      return new Promise<void>((resolve) => {
        setTimeout(() => {
          mockOrder.push('copy-done');
          resolve();
        }, 0);
      });
    }
  }
  return { File, Paths: { document: { uri: 'file:///documents' } } };
});

const mockSmokeTest = jest.fn();
jest.mock('@/lib/modelSmokeTest', () => ({
  runModelSmokeTest: (...args: unknown[]) => mockSmokeTest(...args),
}));

const mockGetModelPath = jest.fn();
const mockSetModelPath = jest.fn();
jest.mock('@/lib/entityStorage', () => ({
  getModelPath: () => mockGetModelPath(),
  setModelPath: (path: string) => {
    mockOrder.push('identity-commit');
    return mockSetModelPath(path);
  },
  setModelId: jest.fn(async () => undefined),
}));

const mockDeleteOrphans = jest.fn();
jest.mock('@/services/modelFiles', () => ({
  deleteOrphanedCuratedModelFiles: (...args: unknown[]) => {
    mockOrder.push('orphans');
    mockDeleteOrphans(...args);
  },
}));

import ModelHubImportScreen from '@/app/model-hub/import';

/** Stands in for SecureStore: setModelPath really does overwrite what getModelPath reads. */
function seedInstalledModel(path: string) {
  let stored: string | null = path;
  mockGetModelPath.mockImplementation(async () => stored);
  mockSetModelPath.mockImplementation(async (next: string) => {
    stored = next;
  });
}

function pickFile(name: string) {
  mockPick.mockResolvedValue({ canceled: false, assets: [{ name, uri: 'file:///cache/picked' }] });
}

const pressImport = async () => {
  const screen = await render(<ModelHubImportScreen />);
  // The whole import runs behind the press, including the state updates that
  // track the smoke test — act it so those land inside the renderer's batch.
  await act(async () => {
    fireEvent.press(screen.getByRole('button'));
  });
};

describe('model-hub custom import', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockOrder.length = 0;
    mockReadRow.mockResolvedValue(null);
    mockRowSaved.value = true;
    mockSmokeTest.mockResolvedValue({ ok: true });
    mockClearRow.mockImplementation(async () => {
      mockOrder.push('clear-row');
    });
  });

  it('clears the download row before committing the model identity', async () => {
    seedInstalledModel('file:///documents/old.gguf');
    pickFile('fresh.gguf');

    await pressImport();

    await waitFor(() => expect(mockSend).toHaveBeenCalled());
    expect(mockOrder.indexOf('clear-row')).toBeGreaterThan(-1);
    expect(mockOrder.indexOf('clear-row')).toBeLessThan(mockOrder.indexOf('identity-commit'));
  });

  it('still imports when clearing the download row fails', async () => {
    mockClearRow.mockRejectedValue(new Error('store down'));
    seedInstalledModel('file:///documents/old.gguf');
    pickFile('fresh.gguf');
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    await pressImport();

    await waitFor(() => expect(mockSend).toHaveBeenCalledWith(expect.objectContaining({ type: 'IMPORT_SMOKE_OK' })));
    warn.mockRestore();
  });

  it('finishes copying the model before smoke testing it', async () => {
    // File.copy() is a Promise in SDK 57. Un-awaited, the smoke test would read
    // a half-written .gguf and reject a perfectly good model as unusable.
    mockSmokeTest.mockImplementation(async () => {
      mockOrder.push('smoke');
      return { ok: true };
    });
    seedInstalledModel('file:///documents/old.gguf');
    pickFile('fresh.gguf');

    await pressImport();

    await waitFor(() => expect(mockSend).toHaveBeenCalled());
    expect(mockOrder).toEqual(['orphans', 'copy-done', 'smoke', 'clear-row', 'identity-commit']);
  });

  it('cleans orphaned catalog files after the pick and before the copy', async () => {
    seedInstalledModel('file:///documents/old.gguf');
    pickFile('fresh.gguf');

    await pressImport();

    await waitFor(() => expect(mockSend).toHaveBeenCalled());
    expect(mockDeleteOrphans).toHaveBeenCalledWith({
      keepModelId: null,
      currentModelPath: 'file:///documents/old.gguf',
    });
    expect(mockOrder.slice(0, 2)).toEqual(['orphans', 'copy-done']);
  });

  it('never writes the import over the file it is about to retire', async () => {
    // The ordinary case, not an edge case: the user re-imports a file whose name
    // matches the installed model. A copy that reused the name would land on the
    // retire path, and IMPORT_SMOKE_OK would delete the model just installed.
    seedInstalledModel('file:///documents/model.gguf');
    pickFile('model.gguf');

    await pressImport();

    await waitFor(() => expect(mockSend).toHaveBeenCalled());
    const [source, dest] = mockCopy.mock.calls[0] as [string, string];
    expect(source).toBe('file:///cache/picked');
    expect(dest).not.toBe('file:///documents/model.gguf');
    expect(dest.endsWith('.gguf')).toBe(true);
  });

  it('reads the outgoing path before setModelPath overwrites it', async () => {
    seedInstalledModel('file:///documents/old.gguf');
    pickFile('fresh.gguf');

    await pressImport();

    await waitFor(() => expect(mockSend).toHaveBeenCalled());
    // The stored path now points at the new model; the retire target must be the
    // one captured on the way in.
    expect(mockSetModelPath).toHaveBeenCalled();
    expect(mockSend).toHaveBeenCalledWith({
      type: 'IMPORT_SMOKE_OK',
      retirePath: 'file:///documents/old.gguf',
    });
  });

  it('retires nothing on a first run, where no model is installed', async () => {
    seedInstalledModel(null as unknown as string);
    pickFile('fresh.gguf');

    await pressImport();

    await waitFor(() => expect(mockSend).toHaveBeenCalled());
    expect(mockSend).toHaveBeenCalledWith({ type: 'IMPORT_SMOKE_OK', retirePath: null });
  });

  it('reports a failure to read the installed model instead of dying silently', async () => {
    // The read sits ahead of the import's own try block. Unhandled, the promise
    // from `void runImport()` would reject into nothing: no picker, no message.
    mockGetModelPath.mockRejectedValue(new Error('keystore locked'));
    pickFile('fresh.gguf');

    await pressImport();

    await waitFor(() =>
      expect(mockSend).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'IMPORT_FAILED', message: expect.stringMatching(/Could not check/) }),
      ),
    );
    expect(mockPick).not.toHaveBeenCalled();
    expect(mockBack).toHaveBeenCalled();
  });

  it('does not retire or install when the model fails its smoke test', async () => {
    seedInstalledModel('file:///documents/old.gguf');
    pickFile('fresh.gguf');
    mockSmokeTest.mockResolvedValue({ ok: false });

    await pressImport();

    await waitFor(() => expect(mockSend).toHaveBeenCalledWith(expect.objectContaining({ type: 'IMPORT_FAILED' })));
    expect(mockSetModelPath).not.toHaveBeenCalled();
    expect(mockBack).toHaveBeenCalled();
  });

  it('deletes the copied file when the smoke test fails', async () => {
    seedInstalledModel('file:///documents/old.gguf');
    pickFile('fresh.gguf');
    mockSmokeTest.mockResolvedValue({ ok: false });

    await pressImport();

    await waitFor(() => expect(mockSend).toHaveBeenCalledWith(expect.objectContaining({ type: 'IMPORT_FAILED' })));
    const dest = (mockCopy.mock.calls[0] as [string, string])[1];
    expect(mockDelete).toHaveBeenCalledWith(dest);
  });

  it('deletes the copied file when the smoke test throws', async () => {
    seedInstalledModel('file:///documents/old.gguf');
    pickFile('fresh.gguf');
    mockSmokeTest.mockRejectedValue(new Error('boom'));

    await pressImport();

    await waitFor(() => expect(mockSend).toHaveBeenCalledWith(expect.objectContaining({ type: 'IMPORT_FAILED' })));
    const dest = (mockCopy.mock.calls[0] as [string, string])[1];
    expect(mockDelete).toHaveBeenCalledWith(dest);
  });

  describe('with a saved download row for model A', () => {
    beforeEach(() => {
      mockReadRow.mockResolvedValue('fast-light');
      seedInstalledModel('file:///documents/old.gguf');
      pickFile('fresh.gguf');
    });

    it('runs the pre-copy sweep keeping the saved download file', async () => {
      await pressImport();
      await waitFor(() => expect(mockSend).toHaveBeenCalled());
      expect(mockDeleteOrphans.mock.calls[0][0]).toEqual({
        keepModelId: 'fast-light',
        currentModelPath: 'file:///documents/old.gguf',
      });
    });

    it('spares only a paused row: any other status frees its partial in the pre-copy sweep', async () => {
      for (const status of ['downloading', 'failed', 'smoke-testing', 'smoke-failed']) {
        mockDeleteOrphans.mockClear();
        mockReadRow.mockResolvedValueOnce({ modelId: 'fast-light', status });
        await pressImport();
        await waitFor(() => expect(mockDeleteOrphans).toHaveBeenCalled());
        expect(mockDeleteOrphans.mock.calls[0][0].keepModelId).toBeNull();
      }
    });

    it('leaves the file and row untouched when the smoke test fails', async () => {
      mockSmokeTest.mockResolvedValue({ ok: false });
      await pressImport();
      await waitFor(() => expect(mockSend).toHaveBeenCalledWith(expect.objectContaining({ type: 'IMPORT_FAILED' })));
      expect(mockDeleteOrphans).toHaveBeenCalledTimes(1);
      expect(mockDeleteOrphans.mock.calls[0][0].keepModelId).toBe('fast-light');
      expect(mockClearRow).not.toHaveBeenCalled();
    });

    it('leaves the file and row untouched when the copy fails', async () => {
      mockCopy.mockImplementationOnce(() => {
        throw new Error('disk full');
      });
      await pressImport();
      await waitFor(() => expect(mockSend).toHaveBeenCalledWith(expect.objectContaining({ type: 'IMPORT_FAILED' })));
      expect(mockDeleteOrphans).toHaveBeenCalledTimes(1);
      expect(mockDeleteOrphans.mock.calls[0][0].keepModelId).toBe('fast-light');
      expect(mockClearRow).not.toHaveBeenCalled();
    });

    it('removes the file and clears the row once the import succeeds', async () => {
      await pressImport();
      await waitFor(() => expect(mockSend).toHaveBeenCalledWith(expect.objectContaining({ type: 'IMPORT_SMOKE_OK' })));
      expect(mockClearRow).toHaveBeenCalled();
      expect(mockDeleteOrphans).toHaveBeenCalledTimes(2);
      expect(mockDeleteOrphans.mock.calls[1][0]).toEqual({
        keepModelId: null,
        currentModelPath: 'file:///documents/old.gguf',
      });
    });

    it('keeps the file in the only sweep when the row clear fails', async () => {
      mockClearRow.mockRejectedValue(new Error('db down'));
      await pressImport();
      await waitFor(() => expect(mockSend).toHaveBeenCalledWith(expect.objectContaining({ type: 'IMPORT_SMOKE_OK' })));
      expect(mockDeleteOrphans).toHaveBeenCalledTimes(1);
      expect(mockDeleteOrphans.mock.calls[0][0].keepModelId).toBe('fast-light');
    });

    it('treats a clear that did not land (rowSaved false) like a failed clear: the sweep keeps the file', async () => {
      mockRowSaved.value = false;
      await pressImport();
      await waitFor(() => expect(mockSend).toHaveBeenCalledWith(expect.objectContaining({ type: 'IMPORT_SMOKE_OK' })));
      expect(mockDeleteOrphans).toHaveBeenCalledTimes(1);
      expect(mockDeleteOrphans.mock.calls[0][0].keepModelId).toBe('fast-light');
    });

    it('skips the pre-copy sweep when the row cannot be read', async () => {
      mockReadRow.mockRejectedValue(new Error('db down'));
      await pressImport();
      await waitFor(() => expect(mockSend).toHaveBeenCalledWith(expect.objectContaining({ type: 'IMPORT_SMOKE_OK' })));
      // No pre-copy sweep; the row then cleared, so only the post-clear keep-null sweep runs.
      expect(mockDeleteOrphans).toHaveBeenCalledTimes(1);
      expect(mockDeleteOrphans.mock.calls[0][0].keepModelId).toBeNull();
      expect(mockClearRow).toHaveBeenCalled();
    });
  });
});
