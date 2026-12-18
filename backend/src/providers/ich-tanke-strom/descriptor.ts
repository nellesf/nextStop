export const ichTankeStromDescriptor = {
  id: "ich_tanke_strom",
  name: "ich-tanke-strom.ch",
  sourceFamily: "authority_open_data",
  countries: ["CH"],
  qualityTier: "authority",
  capabilities: {
    static: true,
    liveAvailability: true,
  },
  license: "Source attribution required. Prior BFE approval required for commercial use.",
  attribution: "Bundesamt für Energie BFE, ich-tanke-strom.ch",
  termsUrl: "https://www.bfe.admin.ch/de/ich-tanke-strom-api",
  legalReviewDate: "2026-12-18",
  expectedStaticRefreshIntervalHours: 24,
  expectedLiveRefreshIntervalSeconds: 60,
  maximumLiveAgeSeconds: 300,
  liveSnapshotRetentionHours: 2,
} as const;
