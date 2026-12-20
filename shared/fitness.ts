import { z } from "zod";
import { id, name } from "./domain.js";

export const activitySchema = z.strictObject({
  stravaId: z.string().regex(/^[0-9]{1,24}$/),
  title: z.string().min(1).max(500),
  type: name,
  start: z.iso.datetime({ offset: true }),
  trainer: z.boolean().default(false),
  description: z.string().max(20000).default(""),
  distance: z.number().nonnegative().optional(),
  duration: z.number().nonnegative().optional(),
  elevation: z.number().optional(),
});
export type Activity = z.infer<typeof activitySchema>;
export const syncSchema = z.strictObject({
  destinationId: id,
  count: z.int().min(1).max(10000).default(20),
  days: z.int().min(1).max(36500).optional(),
  after: z.iso.datetime({ offset: true }).optional(),
  before: z.iso.datetime({ offset: true }).optional(),
  incremental: z.boolean().default(false),
  overlapHours: z.int().min(0).max(720).default(48),
  include: z.array(name).max(100).default([]),
  exclude: z.array(name).max(100).default([]),
  mappings: z.record(name, name).default({}),
  updateExisting: z.boolean().default(false),
  archiveDays: z.int().min(0).max(3650).default(0),
});
export type SyncInput = z.infer<typeof syncSchema>;
export interface SyncRecord {
  id: string;
  sourceId: string;
  destinationId: string;
  stravaId: string;
  title: string;
  activityId: string | null;
  jobId: string | null;
  status: string;
  error: string | null;
  attempts: number;
  updatedAt: string;
}
export interface SyncResult {
  syncedCount: number;
  errorCount: number;
  skippedCount: number;
  activities: { stravaId: string; title: string; status: string; activityId?: string }[];
}
export interface MigrationResult {
  processed: number;
  pending: number;
  ambiguous: number;
  duplicates: number;
  dryRun: boolean;
}
