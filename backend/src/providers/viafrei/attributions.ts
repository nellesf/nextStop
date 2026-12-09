import type { DataAttribution } from "../../domain/candidate-search.js";

export const viaFreiAttributions: readonly DataAttribution[] = [
  {
    id: "viafrei_jet", name: "Monta ApS / JET Strom",
    notice: "JET-Belegung: Monta ApS via Mobilithek und ViaFrei · CC0 1.0. Standortdaten: Monta ApS · Open Data.",
    licenseName: "CC0 1.0", licenseURL: "https://creativecommons.org/publicdomain/zero/1.0/",
    transportName: "ViaFrei", transportURL: "https://viafrei.de/de/connect",
  },
  {
    id: "viafrei_edri", name: "Ampeco Ltd. / E.ON Drive Infrastructure",
    notice: "EDRI-Belegung: Ampeco Ltd. via Mobilithek und ViaFrei · Open Data. Standortdaten: Ampeco Ltd. · CC0 1.0.",
    licenseName: "Open Data (freie Nutzung)", licenseURL: "https://mobilithek.info/offers/972842599324557312",
    transportName: "ViaFrei", transportURL: "https://viafrei.de/de/connect",
  },
  {
    id: "viafrei_vaylens", name: "vaylens GmbH / LEW Natur",
    notice: "LEW-Ladepunkte und Belegung von vaylens GmbH via Mobilithek und ViaFrei · CC0 1.0.",
    licenseName: "CC0 1.0", licenseURL: "https://creativecommons.org/publicdomain/zero/1.0/",
    transportName: "ViaFrei", transportURL: "https://viafrei.de/de/connect",
  },
  {
    id: "viafrei_eround", name: "Hamburger Energienetze GmbH / eRound",
    notice: "Ladepunkte und Belegung von Hamburger Energienetze GmbH (eRound) via Mobilithek und ViaFrei · CC0 1.0.",
    licenseName: "CC0 1.0", licenseURL: "https://creativecommons.org/publicdomain/zero/1.0/",
    transportName: "ViaFrei", transportURL: "https://viafrei.de/de/connect",
  },
];
