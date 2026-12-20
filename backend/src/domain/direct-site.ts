import { dedicatedGermanOperatorLabels } from "./german-operator-labels.js";
import type { GermanLiveProviderId } from "./live-provider.js";

// This model requires a direct CPO publication, the published party and
// the correct issuer on every EVSE. A partner charging brand cannot qualify.
const publishers = [
  ...dedicatedGermanOperatorLabels,
  { provider: "tesla_de", label: "Tesla, Inc.", issuer: "DETSLE", registered: "Tesla Germany GmbH" },
] as const;

export function directOperator(provider: GermanLiveProviderId, name: string | undefined) {
  return publishers.find(p => p.provider === provider && p.label === name);
}
