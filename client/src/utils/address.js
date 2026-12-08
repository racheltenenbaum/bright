export function addressFromComponents(components) {
  if (!components) return null;
  const get = (type) => components.find((c) => c.types.includes(type))?.long_name;

  const streetNumber = get("street_number");
  const route = get("route");
  const locality = get("postal_town") || get("locality");
  const postalCode = get("postal_code");

  const parts = [];
  if (route) parts.push(streetNumber ? `${streetNumber} ${route}` : route);
  if (locality) parts.push(locality);
  if (postalCode) parts.push(postalCode);

  return parts.length ? parts.join(", ") : null;
}

export function addressFromGeocodeResult(result) {
  return (
    addressFromComponents(result?.address_components) ||
    result?.formatted_address ||
    null
  );
}

// Text for a start/destination field after picking an autocomplete
// suggestion. A named place (park, café, station) shows its name — for
// many of them Google's formatted_address has no street at all ("Bryant
// Park" -> "New York, NY 10018, USA"). A typed street address keeps the
// full address: there Google's name is just the address's own first part.
export function fieldLabelForPlace(place) {
  const name = place?.name || "";
  const address = place?.formatted_address || "";
  if (name && !address.startsWith(name)) return name;
  return address || name;
}
