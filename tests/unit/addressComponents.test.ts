import { describe, it, expect } from "vitest";
import { addressFromComponents } from "@/lib/addressComponents";

const c = (longText: string, types: string[], shortText = longText) => ({ longText, shortText, types });

describe("addressFromComponents", () => {
  it("maps a normal street address", () => {
    expect(addressFromComponents([
      c("1600", ["street_number"]),
      c("Amphitheatre Parkway", ["route"], "Amphitheatre Pkwy"),
      c("Cary", ["locality", "political"]),
      c("North Carolina", ["administrative_area_level_1", "political"], "NC"),
      c("27513", ["postal_code"]),
    ])).toEqual({ street: "1600 Amphitheatre Parkway", city: "Cary", state: "NC", zip: "27513" });
  });

  it("falls back to a sublocality when there is no locality", () => {
    expect(addressFromComponents([c("Garner", ["sublocality_level_1", "sublocality"])]).city).toBe("Garner");
  });

  it("returns empty strings rather than undefined for missing parts", () => {
    expect(addressFromComponents([])).toEqual({ street: "", city: "", state: "", zip: "" });
  });
});
