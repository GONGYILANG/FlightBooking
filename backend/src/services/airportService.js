import Airport from "../models/Airport.js";

// Escapes regex metacharacters so user input is matched literally.
function escapeRegularExpression(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function toAirportResponse(airport) {
  return {
    id: airport._id.toString(),
    iataCode: airport.iataCode,
    name: airport.name,
    cityName: airport.cityName,
    countryCode: airport.countryCode,
    timezone: airport.timezone,
  };
}

export async function searchAirports({ query, limit, match = "fuzzy" }) {
  // Autocomplete tolerates spaced spelling ("shang hai" → "Shanghai").
  // Callers explicitly choose exact matching for a complete literal name/code.
  const escapedQuery = match === "exact"
    ? escapeRegularExpression(query)
    : query.split(/\s+/).map(escapeRegularExpression).join("\\s*");
  const containsQuery = new RegExp(match === "exact" ? `^${escapedQuery}$` : escapedQuery, "i");
  const prefixQuery = `^${escapedQuery}`;
  const prefixBranch = (input, then) => ({
    case: { $regexMatch: { input, regex: prefixQuery, options: "i" } },
    then,
  });

  const airports = await Airport.aggregate([
    {
      $match: {
        $or: [
          { iataCode: containsQuery },
          { name: containsQuery },
          { cityName: containsQuery },
        ],
      },
    },
    // Rank priority: 0 exact IATA -> 1 IATA prefix -> 2 exact city -> 3 city prefix -> 4 name prefix -> 5 substring.
    {
      $addFields: {
        searchRank: {
          $switch: {
            branches: [
              { case: { $eq: ["$iataCode", query.toUpperCase()] }, then: 0 },
              prefixBranch("$iataCode", 1),
              { case: { $eq: [{ $toLower: "$cityName" }, query.toLowerCase()] }, then: 2 },
              prefixBranch("$cityName", 3),
              prefixBranch("$name", 4),
            ],
            default: 5,
          },
        },
      },
    },
    { $sort: { searchRank: 1, cityName: 1, name: 1, iataCode: 1, _id: 1 } },
    { $limit: limit },
    {
      $project: {
        iataCode: 1,
        name: 1,
        cityName: 1,
        countryCode: 1,
        timezone: 1,
      },
    },
  ]);

  return airports.map(toAirportResponse);
}
