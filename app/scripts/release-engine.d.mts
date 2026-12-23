import type { EngineInventory } from "../src/lib/storage/engine-inventory";

export interface EngineStore {
  get(key: string): Promise<Buffer | null>;
  /** Must fail when the key exists. */
  putNew(key: string, body: Buffer, contentType: string): Promise<void>;
}

export interface ReleaseEngineOptions {
  dir: string;
  templateSha256: string;
  store: EngineStore;
  write?: boolean;
  log?: (message: string) => void;
}

export function readEngineExport(
  dir: string,
  templateSha256: string,
): { record: EngineInventory; objects: { name: string; body: Buffer; contentType: string }[] };
export function releaseEngine(
  options: ReleaseEngineOptions,
): Promise<{ engineId: string; written: string[] }>;
