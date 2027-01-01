// Turn a Google Place's address components into the form's street/city/state/zip.
// Places API (New) names the fields longText/shortText; kept separate from the
// component so the mapping can be tested without a browser or a Maps key.

export interface PlaceAddressComponent {
  longText?: string | null;
  shortText?: string | null;
  types: string[];
}

export interface ParsedAddress {
  street: string;
  city: string;
  state: string;
  zip: string;
}

function find(components: PlaceAddressComponent[], type: string, key: "longText" | "shortText" = "longText"): string {
  return components.find((c) => c.types.includes(type))?.[key] ?? "";
}

export function addressFromComponents(components: PlaceAddressComponent[]): ParsedAddress {
  const street = [find(components, "street_number"), find(components, "route")].filter(Boolean).join(" ");
  // Some addresses have no locality (unincorporated areas); fall back the way
  // Google's own address-form sample does.
  const city =
    find(components, "locality") ||
    find(components, "sublocality_level_1") ||
    find(components, "sublocality") ||
    find(components, "postal_town") ||
    find(components, "administrative_area_level_3");
  return {
    street,
    city,
    state: find(components, "administrative_area_level_1", "shortText"),
    zip: find(components, "postal_code"),
  };
}
