import { words } from "../../domain/motorway-operator-neighbours.js";

// Keep the evidence for an individual rest area separate from the stricter
// paired-site identity and inventory rules. The name can contain a station
// number, and the carriageway can exist without a corresponding opposite site.
export function isMotorwayServiceArea(name: string, supplement: string, street: string): boolean {
  const text = words([name, supplement, street].join(" "));
  if (!text || /\b(?:autohof|autobahnausfahrt|ausfahrt|abfahrt|anschlussstelle|gewerbegebiet|rasthof|beidseitig|beide richtungen|beiden richtungen)\b/u.test(text)) {
    return false;
  }
  const restArea = /\b(?:(?:autobahn)?(?:rastanlage|raststätte|rastplatz)|pwc|parkplatz mit wc)\b/u.test(text);
  const direction = /\b(?:fahrtrichtung|fahrtichtung|fahrtr|fr) [\p{L}\d]/u.test(text);
  const motorways = new Set(
    Array.from(text.matchAll(/\b(?:a|bab|(?:bundes)?autobahn) ?([1-9]\d{0,2})\b/gu), match => match[1]),
  );
  if (motorways.size > 1) return false;
  const motorway = motorways.size === 1 || /\b(?:bab|(?:bundes)?autobahn(?:rastanlage|raststätte|rastplatz)?)\b/u.test(text);
  return (restArea && (motorway || direction)) || (motorway && direction);
}
