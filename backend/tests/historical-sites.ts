import type scenarios from "../../scripts/historical-simulator/scenarios.json";

// Independently reviewed expectations for the public simulator routes. Numbers
// are power-qualified EVSEs before presentation. Never pin live free counts.
// Each inner list must appear together in ONE result, even if a neighbour is full.
type Site = readonly [operator: string, registerAddress: string, evses: number];
interface Stops {
  parks: readonly (readonly Site[])[];
  exclude?: readonly string[];
  horgau?: "north" | "south";
}

export type Scenario = keyof typeof scenarios;
export const alwaysRun = ["A8Preferred", "A8McDonalds"] as const satisfies readonly Scenario[];

const merklingen = "89188 Merklingen Nellingerstr. 25";
const faust = "85051 Ingolstadt Fauststraße 3";
const friedberg = "86316 Friedberg Winterbruckenweg";
const jettingen = "89343 Jettingen-Scheppach Robert-Bosch-Str.";
const ingolstadtJet = "85051 Ingolstadt Am Hochfeldweg 2a";
const pfalz = "85051 Ingolstadt Am Hochfeldweg 4";
const eifelEast = "54533 Niederöfflingen Eifel Ost 0";
const eifelWest = "54533 Niederöfflingen Eifel West 0";
const lechNorth = "86899 Landsberg am Lech Lechwiesen Nord 0";
const lechSouth = "86899 Landsberg am Lech Lechwiesen Süd 0";
const lichtendorfNorth = "44289 Dortmund Lichtendorf Nord 0";
const lichtendorfSouth = "58239 Schwerte Lichtendorf Süd 0";
const koeschingWest = "85120 Hepberg Köschinger Forst West 0";
const koeschingEast = "85120 Hepberg Köschinger Forst Ost 0";
const streitheim: Site = ["Autostrom plus", "86497 Horgau Herpfenried 0", 6];
const single = (...site: Site): Stops => ({ parks: [[site]] });
const landsberg: Site = ["EnBW", "86899 Landsberg am Lech Breslauer Str. 27", 2];
const oneWay = (address: string, opposite: string, ...also: Site[]): Stops => ({
  parks: [[["IONITY", address, 6]], ...also.map(site => [site])], exclude: [opposite],
});

export const expectations: Record<Scenario, Stops> = {
  A8Preferred: { parks: [
    [["JET", "89312 Günzburg Lochfelbenstr. 39", 8]],
    [["EnBW", "89129 Langenau/Seligweiler Flurstück 313", 4], ["Tesla", "89081 Ulm Seligweiler 1", 36]],
  ] },
  // The free minimum can change which restaurants survive. Validate the
  // complete, nonempty result and its filter decisions, not a particular rank.
  A8McDonalds: { parks: [] },
  // The larger window can change all five results. Check every returned
  // operator against the candidate response and require a preferred anchor.
  A8PreferredWide: { parks: [] },
  Merklingen250: single("IONITY", merklingen, 24),
  Merklingen300: single("IONITY", merklingen, 24),
  Merklingen350: single("IONITY", merklingen, 24),
  Merklingen400: single("IONITY", merklingen, 8),
  MunichA8MG: { parks: [
    [["EnBW", friedberg + " 51", 2], ["Fastned", friedberg + " 53", 4], ["IONITY", friedberg + " 66", 16]],
    [["IONITY", "86169 Augsburg Mühlhauser Str. 51c", 6]],
    [["EnBW", "86165 Augsburg Südtiroler Straße 1", 2]],
  ] },
  Friedberg150: { parks: [[["EnBW", friedberg + " 51", 4], ["LEW", friedberg + " 55", 4],
    ["LEW", friedberg + " 66", 4]]] },
  Friedberg400: single("IONITY", friedberg + " 66", 10),
  TripAugsburg: { parks: [
    [["Fastned", "89278 Nersingen An der Leibi 1", 4], ["Circle K", "89278 Nersingen An der Leibi 1", 10]],
    [["EnBW", "89129 Langenau/Seligweiler Flurstück 313", 4]],
  ] },
  Gersthofen: single("Plenitude", "86368 Gersthofen Mercedesring 2", 8),
  Jettingen: { parks: [[["Allego", jettingen + " 10", 4], ["EWE Go", jettingen + " 12", 2],
    ["EnBW", jettingen + " 5", 8], ["IONITY", jettingen + " 10", 18], ["Shell", jettingen + " 10", 6]]] },
  MunichA9: { parks: [
    [["Shell", "85301 Schweitenkirchen Robert-Koch-Str. 1", 8]],
    [["EWE Go", "85084 Reichertshofen Am Auer Bach 2", 4], ["EnBW", "85084 Reichertshofen Logistikring 10", 6]],
    [["IONITY", koeschingEast, 6]],
  ], exclude: [koeschingWest] },
  A9South350: oneWay(koeschingWest, koeschingEast),
  Eriag200: { parks: [[["EnBW", "85053 Ingolstadt Eriagstraße 13", 2], ["Numbat", "85053 Ingolstadt Eriagstraße 11", 4]]] },
  // Require a neighbouring positive control and a separate 50 kW run.
  FaustWest300: { ...single("EnBW", "85053 Ingolstadt Eriagstraße 13", 2), exclude: [faust] },
  FaustWest50x4: single("Aral", faust, 1),
  A8West6: { ...single(...streitheim), horgau: "north" },
  A8East6: { ...single(...streitheim), horgau: "south" },
  A1North: { parks: [[["IONITY", eifelEast, 6], ["EnBW", "54533 Niederöffingen Autobahnraststätte Eifel Ost 0", 2]]],
    exclude: [eifelWest, "54533 Niederöffingen Autobahn 0"] },
  A1South: { parks: [[["IONITY", eifelWest, 6], ["EnBW", "54533 Niederöffingen Autobahn 0", 2]]],
    exclude: [eifelEast, "54533 Niederöffingen Autobahnraststätte Eifel Ost 0"] },
  A96East: oneWay(lechSouth, lechNorth, landsberg),
  A96West: oneWay(lechNorth, lechSouth, landsberg),
  LichtendorfEast300: oneWay(lichtendorfSouth, lichtendorfNorth, ["Citywatt", "59174 Kamen Kamen Karree 3", 10]),
  LichtendorfWest300: oneWay(lichtendorfNorth, lichtendorfSouth),
  IngolstadtJET: single("JET", ingolstadtJet, 4),
  PfalzIngolstadt: { parks: [[["JET", ingolstadtJet, 4], ["Pfalzwerke", pfalz, 6]]] },
  PfalzRoessrath: single("Pfalzwerke", "51503 Rösrath Hanns-Martin-Schleyer-Str. 1", 8),
  CircleIngolstadt: single("Circle K", "85053 Ingolstadt Manchinger Str. 84", 4),
  CircleEckental: single("Circle K", "90542 Eckental Dr.-Otto-Leich-Str. 8", 6),
  CircleIdstein: single("Circle K", "65510 Idstein Wiesbadener Str. 77", 4),
  CircleSaarbruecken: single("Circle K", "66117 Saarbrücken Metzer Str. 123", 6),
  CircleAlsfeld: single("Circle K", "36304 Alsfeld Pfefferhöhe 18", 4),
  CircleSuhl: single("Circle K", "98527 Suhl Schützenstr. 1a", 2),
  JETLaupheim: single("JET", "88471 Laupheim Kässbohrerstr. 2", 8),
  FastnedHildesheim: single("Fastned", "31135 Hildesheim Albert-Einstein-Straße 0", 4),
  SieverstedtSouth: single("Fastned", "24885 Sieverstedt Angelboweg 20", 6),
  EONKarlsfeld: single("E.ON", "85757 Karlsfeld Dr.-Ernst-Zimmermann-Allee 5", 8),
  EONAvus: single("E.ON", "14055 Berlin Alte Allee 0", 2),
  ShellKaiserdamm: single("Shell", "14057 Berlin Kaiserdamm 34", 4),
  EONFuerstenwalde: single("E.ON", "15517 Fürstenwalde/Spree-Nord Rebstockstraße 2 2", 4),
  CCOffenburg: single("Comfortcharge", "77656 Offenburg Schutterwälder Str. 4-6", 2),
  CCStadthagen: single("Comfortcharge", "31655 Stadthagen Bahnhofstr. 15b", 2),
  CCHamburgWest: single("Comfortcharge", "22559 Hamburg Rissener Busch 23", 2),
  FaustPreferred50x4: { parks: [
    [["EnBW", "85057 Ingolstadt Am Westpark 5", 8]],
    [["EWE Go", "85051 Ingolstadt Münchener Str. 134", 2], ["Aral", faust, 1]],
    [["EnBW", "85057 Ingolstadt Furtwänglerstraße 6", 4]],
    [["EnBW", "85053 Ingolstadt Eriagstraße 13", 4], ["Allego", "85053 Ingolstadt Wankelstraße 3", 1]],
    [["EnBW", "85055 Ingolstadt Goethestraße 145", 4]],
  ] },
  TripBurgau: { parks: [
    [["Shell", "89150 Laichingen Rudolf-Diesel-Str. 1", 4]],
    [["Shell", "73230 Kirchheim unter Teck Dettinger Strasse 76", 2]],
  ] },
  TripKM240: { parks: [
    [["IONITY", "76694 Forst Bruchsal Ost 0", 6]],
    [["EnBW", "76646 Bruchsal Kammerforststraße 19", 8]],
    [["IONITY", "76646 Bruchsal Molzaustr. 4", 8]],
    [["EWE Go", "76709 Kronau Am Autobahnzubringer 3", 4], ["Shell", "76709 Kronau Am Autobahnzubringer 1", 8]],
  ] },
  TripKM400: { parks: [
    [["EnBW", "56281 Dörth Trinkbornstr. 11", 8], ["Shell", "56281 Emmelshausen Trinkbornstrasse 10", 4]],
    [["EnBW", "56333 Winningen Raststätte Moseltal Ost 0", 2]],
    [["EnBW", "56072 Koblenz Am Rübenacher Wald 2", 4]],
  ] },
  TripKM528: { parks: [
    [["EWE Go", "41189 Mönchengladbach Adolf-Kempken-Weg 121", 2], ["Shell", "41189 Mönchengladbach Adolf-Kempken-Weg 141", 6]],
    [["EnBW", "41238 Mönchengladbach Ottostraße 3-5", 2]],
  ] },
};

// Without a per-search Tesla power correction only 20 of the 36 register
// points at Seligweiler qualify at 250 kW. See fixtures/seligweiler.ts.
export const staticExpectations: Record<Scenario, Stops> = {
  ...expectations,
  A8Preferred: { parks: [
    [["JET", "89312 Günzburg Lochfelbenstr. 39", 8]],
    [["EnBW", "89129 Langenau/Seligweiler Flurstück 313", 4], ["Tesla", "89081 Ulm Seligweiler 1", 20]],
  ] },
};
