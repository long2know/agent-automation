import type { Activity, Fields } from "../../shared/index.js";
import type { App, ResolvedConnection } from "../core.js";

export interface ActivityFile {
  filename: string;
  bytes: Buffer;
  format: "original" | "converted";
}
export interface ImportJob {
  id: string;
  route: string;
  retryAfter: number;
}
export interface Endurain {
  test(): Promise<void>;
  list(page: number, limit: number): Promise<Fields[]>;
  get(activityId: string): Promise<Fields>;
  upload(file: ActivityFile, key: string): Promise<ImportJob>;
  wait(job: ImportJob): Promise<string>;
  metadata(activityId: string, source: Activity, mappings: Record<string, string>): Promise<void>;
  matches(activityId: string, stravaId: string): Promise<boolean>;
}
export type EndurainFactory = (app: App, connection: ResolvedConnection, signal: AbortSignal) => Endurain;
export type PrepareFile = (
  filename: string,
  bytes: Buffer,
  activity: Activity,
  maxBytes: number,
) => Promise<ActivityFile>;
