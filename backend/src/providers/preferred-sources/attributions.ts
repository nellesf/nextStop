import type { DataAttribution } from "../../domain/candidate-search.js";

// Separate public pages from the licences of the open-data feeds.
export const operatorPageAttributions: readonly DataAttribution[] = [
  { id: "jet_page", name: "JET", notice: "Zusätzliche Belegungsquelle für JET · JET Tankstellen Deutschland GmbH",
    licenseName: "Betreiberseite", licenseURL: "https://www.jet.de/tankstellen" },
  { id: "shell_page", name: "Shell Recharge", notice: "Zusätzliche Belegungsquelle für Shell Recharge · Shell",
    licenseName: "Betreiberseite", licenseURL: "https://find.shell.com/de/" },
  { id: "ewe_page", name: "EWE Go", notice: "Zusätzliche Belegungsquelle für EWE Go · EWE Go GmbH",
    licenseName: "Betreiberseite", licenseURL: "https://www.ewe-go.de/laden-unterwegs/ewe-go-ladestationen/" },
];
