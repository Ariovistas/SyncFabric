// Admission limits from plan S00 "Hard limits at admission" (beta keeps the same numbers).
export const LIMITS = {
  actorsPerGeneration: 32,
  textAtomsPerGeneration: 100_000,
  mapKeysPerGeneration: 2_000,
  opsPerGeneration: 100_000,
  opEncodedBytes: 16 * 1024,
  scalarsPerInsert: 256,
  idsPerDelete: 256,
  frameBytes: 64 * 1024,
  mapKeyMinBytes: 1,
  mapKeyMaxBytes: 128,
  mapValueMaxBytes: 4 * 1024,
  pendingOps: 2_000,
  leaseDays: 7,
} as const;
