# ADR 0023: Charging stops near preferred operators

- Status: Accepted
- Date: 2026-12-20
- Owner decision: Offer EnBW, JET and EWE Go as an alternative to selecting a restaurant. Include other nearby operators and keep the stop eligible when the preferred operators are occupied.

## Decision

The stop selector has three mutually exclusive modes. The existing all-parks
and restaurant modes keep their rules. The new preferred-operator mode
extends the search rules of ADRs 0006, 0010, 0012 and 0022 as follows.

- Use the same fixed set of operator names in the backend and NextStopCore.
  Match normalized register names exactly. Roaming agreements, prices and
  restaurant availability play no part in this choice.
- Use the existing power-specific fine parks. Require a preferred location
  with a qualifying EVSE. Include other fine parks whose power-specific
  navigation point is within 500 m geodesic distance of that location,
  inclusively. As with restaurants, the fine park is the unit of proximity.
  Every park must pass the route corridor, motorway side and driving range.
- Select candidates before pagination. Keep even a single qualifying EVSE
  until the app has collected the complete group across pages. Each fine
  park occurs once. Process preferred parks in driving-distance order with
  stable ID ties. Combine circles while all circles in a group have a park
  in common. Each preferred park stays with its circle. Assign a shared
  alternative to the first qualifying neighbourhood in that order. This
  prevents unbounded chains of adjacent stops.
- Require Apple confirmation of at least one preferred operator. Rebuild
  the circles with the confirmed operators, remove unsupported neighbours
  and check smaller groups again if the set of parks changes. Keep one
  count and Maps destination per exact operator name, preferred names first.
- Apply the size minimum and the optional free-EVSE minimum to the entire
  confirmed group. Count confirmed free plus unknown once per eligible EVSE.
  A fully occupied preferred operator still establishes the location.
  Complete demand reads before publishing a fixed result list. Only check
  as many groups as necessary to fill the remaining slots.
- The nearest surviving member supplies the MapKit driving distance. Rank
  only by that distance and return at most five stops. No tariff comparison
  or price guarantee is implied.

## Compatibility

Persist the choice in the iPhone profile. CarPlay edits the ride copy only.
Missing values mean the option is off. Send `nearPreferredOperators` only
when enabled and reject combining it with a restaurant. Send no personal
provider list or profile identifier. Deploy the API before using the option
in the app. Existing park projections and availability contexts suffice,
so no database migration or reimport is needed.
