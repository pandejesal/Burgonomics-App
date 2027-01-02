import * as React from "react";
import { MapPin, Search } from "lucide-react";
import {
  searchPlacesNominatim,
  type NominatimSearchResult,
} from "@/features/addresses/utils/nominatimSearch";

interface PlaceSearchBoxProps {
  idPrefix: string;
  onSelect: (result: NominatimSearchResult) => void;
}

/**
 * Address/area/landmark search box backed by OpenStreetMap Nominatim.
 * Uses semantic tokens and >=14px type so it complies with the delivery-surface
 * readability contract, and never triggers an enclosing `<form>` submission.
 */
export function PlaceSearchBox({ idPrefix, onSelect }: PlaceSearchBoxProps) {
  const inputId = `${idPrefix}-place-search`;
  const [query, setQuery] = React.useState("");
  const [searching, setSearching] = React.useState(false);
  const [results, setResults] = React.useState<NominatimSearchResult[]>([]);
  const [feedback, setFeedback] = React.useState<string | null>(null);
  const abortRef = React.useRef<AbortController | null>(null);

  React.useEffect(
    () => () => {
      abortRef.current?.abort();
    },
    [],
  );

  const runSearch = async () => {
    const trimmed = query.trim();
    if (!trimmed) {
      setResults([]);
      setFeedback("Enter a building, area, landmark, or pincode to search.");
      return;
    }
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setSearching(true);
    setFeedback(null);

    const outcome = await searchPlacesNominatim(trimmed, controller.signal);
    if (outcome.status === "aborted") return;
    setSearching(false);

    if (outcome.status === "error") {
      setResults([]);
      setFeedback(outcome.message);
      return;
    }
    setResults(outcome.results);
    if (outcome.results.length === 0) {
      setFeedback("No matching places found. Try a nearby landmark or pin on the map.");
    }
  };

  const handleSelect = (item: NominatimSearchResult) => {
    setResults([]);
    setFeedback(null);
    onSelect(item);
  };

  return (
    <div role="search" className="space-y-2">
      <label htmlFor={inputId} className="type-label-large block text-text-secondary">
        Search building, area, or pincode
      </label>
      <div className="flex items-stretch gap-2">
        <input
          id={inputId}
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              e.stopPropagation();
              void runSearch();
            }
          }}
          placeholder="e.g. Shyamal Cross Road, Satellite, 380015"
          className="min-h-11 min-w-0 flex-1 rounded-xl border border-divider bg-bg-secondary px-3.5 py-2.5 text-sm font-medium text-text outline-none focus:border-primary"
        />
        <button
          type="button"
          onClick={() => void runSearch()}
          disabled={searching}
          aria-label="Search delivery area"
          className="inline-flex min-h-11 shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-xl bg-primary px-4 py-2.5 text-sm font-semibold text-primary-foreground shadow-xs transition-colors hover:bg-primary-hover disabled:opacity-50"
        >
          <Search className="h-4 w-4" aria-hidden />
          <span>{searching ? "Searching…" : "Find"}</span>
        </button>
      </div>

      {feedback && (
        <p role="status" className="text-sm leading-relaxed text-text-secondary">
          {feedback}
        </p>
      )}

      {results.length > 0 && (
        <ul
          aria-label="Matching delivery locations"
          className="divide-y divide-divider overflow-hidden rounded-xl border border-divider bg-surface shadow-sm"
        >
          {results.map((item) => (
            <li key={item.placeId}>
              <button
                type="button"
                onClick={() => handleSelect(item)}
                className="flex min-h-11 w-full cursor-pointer items-start gap-2.5 px-3.5 py-2.5 text-left text-sm text-text transition-colors hover:bg-bg-secondary"
              >
                <MapPin className="mt-0.5 h-4 w-4 shrink-0 text-primary-text" aria-hidden />
                <span className="min-w-0 flex-1 leading-snug">{item.displayName}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
