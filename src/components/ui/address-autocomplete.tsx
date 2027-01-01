"use client";

import { useEffect, useRef, useState } from "react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { addressFromComponents, type PlaceAddressComponent } from "@/lib/addressComponents";

// Address autocomplete on Places API (New).
//
// The legacy `google.maps.places.Autocomplete` widget is not available to Maps
// projects created since March 2025, so this uses the Places (New) data API —
// AutocompleteSuggestion + Place.fetchFields — behind the app's own input and
// dropdown, which keeps the form's styling. Without a key it degrades to plain
// address fields, exactly as before.

// Minimal types for the parts of the Maps JS API used here (avoids requiring
// @types/google.maps).
interface PlacePrediction {
  text: { toString(): string };
  toPlace(): {
    fetchFields(opts: { fields: string[] }): Promise<unknown>;
    addressComponents?: PlaceAddressComponent[];
    location?: { lat(): number; lng(): number } | null;
  };
}
interface PlacesLibrary {
  AutocompleteSessionToken: new () => object;
  AutocompleteSuggestion: {
    fetchAutocompleteSuggestions(request: {
      input: string;
      sessionToken?: object;
      includedRegionCodes?: string[];
    }): Promise<{ suggestions: Array<{ placePrediction: PlacePrediction | null }> }>;
  };
}
declare global {
  interface Window {
    google?: { maps: { importLibrary(name: "places"): Promise<unknown> } };
    __ataMapsReady?: () => void;
  }
}

interface AddressAutocompleteProps {
  defaultStreet?: string | null;
  defaultCity?: string | null;
  defaultState?: string | null;
  defaultZip?: string | null;
  defaultLatitude?: number | null;
  defaultLongitude?: number | null;
}

// One script load shared by every form on the page.
let placesPromise: Promise<PlacesLibrary | null> | null = null;

function loadPlaces(): Promise<PlacesLibrary | null> {
  const apiKey = process.env.NEXT_PUBLIC_GOOGLE_MAPS_API_KEY;
  if (!apiKey) return Promise.resolve(null);
  if (placesPromise) return placesPromise;

  placesPromise = new Promise<PlacesLibrary | null>((resolve) => {
    window.__ataMapsReady = () => {
      window.google!.maps.importLibrary("places")
        .then((lib) => resolve(lib as PlacesLibrary))
        .catch(() => resolve(null));
    };
    const script = document.createElement("script");
    script.src = `https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(apiKey)}&v=weekly&loading=async&callback=__ataMapsReady`;
    script.async = true;
    script.onerror = () => resolve(null);
    document.head.appendChild(script);
  });
  return placesPromise;
}

const MIN_QUERY_LENGTH = 3;
const DEBOUNCE_MS = 250;

export function AddressAutocomplete({
  defaultStreet,
  defaultCity,
  defaultState,
  defaultZip,
  defaultLatitude,
  defaultLongitude,
}: AddressAutocompleteProps) {
  const streetRef = useRef<HTMLInputElement>(null);
  const [city, setCity] = useState(defaultCity ?? "");
  const [state, setState] = useState(defaultState ?? "");
  const [zip, setZip] = useState(defaultZip ?? "");
  const [lat, setLat] = useState<number | null>(defaultLatitude ?? null);
  const [lng, setLng] = useState<number | null>(defaultLongitude ?? null);

  const [places, setPlaces] = useState<PlacesLibrary | null>(null);
  const [suggestions, setSuggestions] = useState<PlacePrediction[]>([]);
  const [active, setActive] = useState(-1);
  const sessionToken = useRef<object | null>(null);
  const debounce = useRef<ReturnType<typeof setTimeout> | null>(null);
  const requestSeq = useRef(0);

  useEffect(() => {
    let cancelled = false;
    loadPlaces().then((lib) => { if (!cancelled) setPlaces(lib); });
    return () => {
      cancelled = true;
      if (debounce.current) clearTimeout(debounce.current);
    };
  }, []);

  function closeList() {
    setSuggestions([]);
    setActive(-1);
  }

  function onStreetInput(value: string) {
    // Coordinates belong to a picked suggestion. Typed-over text no longer
    // matches them, and stale coordinates would mislead the scheduler's
    // distance checks — so they are cleared until a suggestion is picked again.
    setLat(null);
    setLng(null);

    if (!places) return;
    if (debounce.current) clearTimeout(debounce.current);
    if (value.trim().length < MIN_QUERY_LENGTH) { closeList(); return; }

    debounce.current = setTimeout(() => {
      const seq = ++requestSeq.current;
      sessionToken.current ??= new places.AutocompleteSessionToken();
      places.AutocompleteSuggestion.fetchAutocompleteSuggestions({
        input: value,
        sessionToken: sessionToken.current,
        includedRegionCodes: ["us"],
      })
        .then(({ suggestions: found }) => {
          if (seq !== requestSeq.current) return; // a newer keystroke won
          setSuggestions(found.map((s) => s.placePrediction).filter((p): p is PlacePrediction => p !== null));
          setActive(-1);
        })
        .catch(() => { if (seq === requestSeq.current) closeList(); });
    }, DEBOUNCE_MS);
  }

  async function choose(prediction: PlacePrediction) {
    closeList();
    requestSeq.current++; // drop any lookup still in flight
    try {
      const place = prediction.toPlace();
      await place.fetchFields({ fields: ["addressComponents", "location"] });
      const parsed = addressFromComponents(place.addressComponents ?? []);
      if (streetRef.current) streetRef.current.value = parsed.street || prediction.text.toString();
      setCity(parsed.city);
      setState(parsed.state);
      setZip(parsed.zip);
      setLat(place.location?.lat() ?? null);
      setLng(place.location?.lng() ?? null);
    } catch {
      // Keep whatever was typed; the fields stay editable by hand.
    } finally {
      sessionToken.current = null; // a selection ends the billing session
    }
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    // Enter picks a suggestion — it never submits the form from here.
    if (e.key === "Enter") {
      e.preventDefault();
      if (active >= 0 && suggestions[active]) void choose(suggestions[active]);
      return;
    }
    if (suggestions.length === 0) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((i) => (i + 1) % suggestions.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((i) => (i <= 0 ? suggestions.length - 1 : i - 1));
    } else if (e.key === "Escape") {
      closeList();
    }
  }

  return (
    <div className="space-y-4">
      <div className="relative space-y-1.5">
        <Label htmlFor="street">Street</Label>
        <Input
          ref={streetRef}
          id="street"
          name="street"
          defaultValue={defaultStreet ?? ""}
          placeholder="Start typing an address…"
          autoComplete="off"
          role="combobox"
          aria-expanded={suggestions.length > 0}
          aria-controls="street-suggestions"
          aria-activedescendant={active >= 0 ? `street-suggestion-${active}` : undefined}
          onChange={(e) => onStreetInput(e.target.value)}
          onKeyDown={onKeyDown}
          onBlur={() => closeList()}
        />
        {suggestions.length > 0 && (
          <ul
            id="street-suggestions"
            role="listbox"
            className="absolute z-50 mt-1 w-full overflow-hidden rounded-md border border-border bg-popover text-popover-foreground shadow-md"
          >
            {suggestions.map((s, i) => (
              <li
                key={`${i}-${s.text.toString()}`}
                id={`street-suggestion-${i}`}
                role="option"
                aria-selected={i === active}
                className={`cursor-pointer px-3 py-2 text-sm ${i === active ? "bg-accent text-accent-foreground" : ""}`}
                // mousedown, not click: fires before the input's blur closes the list.
                onMouseDown={(e) => { e.preventDefault(); void choose(s); }}
                onMouseEnter={() => setActive(i)}
              >
                {s.text.toString()}
              </li>
            ))}
          </ul>
        )}
      </div>
      <div className="grid grid-cols-3 gap-4">
        <div className="col-span-1 space-y-1.5">
          <Label htmlFor="city">City</Label>
          <Input
            id="city"
            name="city"
            value={city}
            onChange={(e) => setCity(e.target.value)}
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="state">State</Label>
          <Input
            id="state"
            name="state"
            maxLength={2}
            placeholder="OR"
            value={state}
            onChange={(e) => setState(e.target.value)}
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="zip">ZIP</Label>
          <Input
            id="zip"
            name="zip"
            value={zip}
            onChange={(e) => setZip(e.target.value)}
          />
        </div>
      </div>
      {/* Hidden inputs carry lat/lng through FormData */}
      <input type="hidden" name="latitude" value={lat ?? ""} />
      <input type="hidden" name="longitude" value={lng ?? ""} />
    </div>
  );
}
