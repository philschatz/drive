/**
 * A real DriveEngine for a test: the real keyhive, backend and Repo, on
 * in-memory storage, with no relay (the engine stands in an adapter that never
 * connects). Nothing of the engine is replaced — `init` runs as it does in the
 * worker.
 *
 * A device is its storage, its old storage and its key/value store; `boot`
 * again with the same three and it is the same device after a reload.
 */
import { DriveEngine, type DriveEngineInstance } from '../../src/shared/drive-engine';
import type { LegacyStorage } from '../../src/shared/legacy-storage';
import { makeDriveStorage, makeMemKv, type DriveMemStorage } from './mem-storage';

export interface Device {
  storage: DriveMemStorage;
  /** What a build from before this storage generation left, if anything. */
  legacy?: LegacyStorage;
  kv: ReturnType<typeof makeMemKv>;
}

export interface BootedEngine extends Device {
  engine: DriveEngineInstance;
  /** Every event the engine emitted, in order. */
  emitted: any[];
  /** Send a request and return the `result` event that answers it. */
  request(msg: Record<string, unknown>): Promise<{ result?: any; error?: string }>;
  /** The request's result, or a thrown Error carrying the engine's message. */
  ask(msg: Record<string, unknown>): Promise<any>;
  types(): string[];
}

export const newDevice = (seed: Partial<Device> = {}): Device => ({
  storage: seed.storage ?? makeDriveStorage(),
  legacy: seed.legacy,
  kv: seed.kv ?? makeMemKv(),
});

const running = new Set<DriveEngineInstance>();

/** Construct the engine on a device and run `init`. */
export async function boot(device: Device = newDevice()): Promise<BootedEngine> {
  const emitted: any[] = [];
  const engine = new DriveEngine({
    emit: (event: any) => { emitted.push(event); },
    storage: device.storage,
    legacyStorage: device.legacy,
    kv: device.kv as any,
    network: { sendOverlayFrame: () => {}, onRendezvousFrame: () => {} },
  });
  running.add(engine);
  let nextId = 1;
  const request = async (msg: Record<string, unknown>) => {
    const id = nextId++;
    await engine.handleMessage({ ...msg, id } as any);
    const answer = emitted.find((e) => e.type === 'result' && e.id === id);
    if (!answer) throw new Error(`the engine did not answer ${String(msg.type)}`);
    return answer as { result?: any; error?: string };
  };
  await engine.handleMessage({ type: 'init' } as any);
  return {
    ...device, engine, emitted, request,
    ask: async (msg) => {
      const answer = await request(msg);
      if (answer.error) throw new Error(answer.error);
      return answer.result;
    },
    types: () => emitted.map((e) => e.type),
  };
}

/** Stop an engine: what a reload does to it. Its device can be booted again. */
export async function stop(booted: BootedEngine): Promise<void> {
  running.delete(booted.engine);
  await booted.engine.shutdown();
}

/** Stop every engine a test left running. Call from `afterEach`. */
export async function stopAll(): Promise<void> {
  for (const engine of [...running]) {
    running.delete(engine);
    await engine.shutdown().catch(() => {});
  }
}
