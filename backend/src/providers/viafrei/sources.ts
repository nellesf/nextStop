const cc0 = "CC0 1.0";
const openData = "LICENSE_FREE_USE_OPEN_DATA";

/** Minimum radius supported by ViaFrei's find_charging_station. */
export const viaFreiRadiusKm = 1;

// Verify both source offers and their separate distribution terms on each isolated response.
export const viaFreiSources = {
  jet: {
    prefix: "afir_monta", dynamic: "963870983660167168", inventory: "963836072152719360",
    publisher: "Monta ApS", dynamicTerms: cc0, inventoryTerms: openData,
    labels: ["jet", "jetstrom", "jettankstellendeutschlandgmbh"],
  },
  edri: {
    prefix: "afir_edri", dynamic: "972842599324557312", inventory: "972837891969273856",
    publisher: "Ampeco Ltd. (EDRI)", dynamicTerms: openData, inventoryTerms: cc0,
    labels: ["edri", "eondriveinfrastructure", "eondriveinfrastructuregmbh", "eondrivepublic"],
  },
  vaylens: {
    prefix: "afir_vaylens", dynamic: "979364650281549824", inventory: "979363267193040896",
    publisher: "vaylens GmbH", dynamicTerms: cc0, inventoryTerms: cc0, labels: ["lewnaturgmbh"],
  },
  eround: {
    prefix: "afir_eround", dynamic: "961629419076456448", inventory: "961625658278940672",
    publisher: "Hamburger Energienetze GmbH (eRound)", dynamicTerms: cc0, inventoryTerms: cc0,
    labels: [] as string[],
  },
};

export type ViaFreiOperator = keyof typeof viaFreiSources;
