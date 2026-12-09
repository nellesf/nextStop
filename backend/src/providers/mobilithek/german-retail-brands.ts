// These German legal operators publish their networks through Eco-Movement under the brand name.
// The ID issuer alone is insufficient, particularly for Shell's roaming platform.
export const germanRetailBrands = [
  { brand: "Aral pulse", legalOperator: "BP Europa SE", issuer: "DEBPEE", registerDisplayName: "Aral Pulse" },
  { brand: "Shell Recharge", legalOperator: "Shell Deutschland GmbH", issuer: "DETNME", registerDisplayName: null },
  { brand: "Vattenfall InCharge", legalOperator: "Vattenfall Smarter Living GmbH", issuer: "DEVATE", registerDisplayName: null },
  { brand: "CutPower", legalOperator: "Chargeforce GmbH & CO. KG", issuer: "DECPWE", registerDisplayName: "CutPower Charging Hub" },
  { brand: "mblty charging", legalOperator: "Tank & Rast Entwicklungsgesellschaft mbH", issuer: "DEMBTE", registerDisplayName: null },
  { brand: "mblty charging", legalOperator: "mblty GmbH", issuer: "DEMBLE", registerDisplayName: "mblty GmbH" },
] as const;

// A trading name published by different legal operators cannot identify either in the register.
export const sharedRetailBrands = [...new Set(germanRetailBrands.map(rule => rule.brand))]
  .filter(brand => germanRetailBrands.filter(rule => rule.brand === brand).length > 1);
