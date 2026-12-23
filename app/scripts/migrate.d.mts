export interface MigrationFile {
  version: string;
  fullPath: string;
  sql: string;
  sha256: string;
}

export interface MigrationQueryClient {
  query(
    sql: string,
    params?: readonly unknown[],
  ): Promise<{ rows: Record<string, unknown>[] }>;
  connect?(): Promise<void>;
  end?(): Promise<void>;
}

export interface MigrationLogger {
  log(message: string): void;
}

export interface RunMigrationsOptions {
  databaseUrl?: string;
  dir?: string;
  logger?: MigrationLogger;
  client?: MigrationQueryClient;
}

export interface RunMigrationsResult {
  newlyApplied: number;
  skipped: number;
  total: number;
}

export const MIGRATION_ADVISORY_LOCK_KEY: string;

export function computeMigrationSha256(sql: string): string;
export function loadMigrationFiles(dir?: string): MigrationFile[];
export function ensureMigrationTable(client: MigrationQueryClient): Promise<void>;
export function runMigrations(
  options?: RunMigrationsOptions,
): Promise<RunMigrationsResult>;
