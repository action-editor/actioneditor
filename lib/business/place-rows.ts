/** A file of cities to rows of the places table (scripts/load-places.ts). Pure. */
import { searchKey, slugOf } from "./profile";

export interface PlaceRow {
	id: string;
	kind: 0 | 1 | 2;
	label: string;
	name_key: string;
	search: string;
	population: number;
	lat: number | null;
	lon: number | null;
}

/** Two spellings of one country in such files. */
const COUNTRY: Record<string, string> = {
	"Gambia, The": "The Gambia",
	"South Georgia And South Sandwich Islands": "South Georgia and South Sandwich Islands",
	"Virgin Islands, British": "British Virgin Islands",
};

/**
 * Each country and state once, then the cities. Of cities that share a name within one country or
 * state, and so cannot be told apart in a list, the largest is kept.
 */
export function placeRows(tsv: string): PlaceRow[] {
	const [head, ...lines] = tsv.replace(/^\uFEFF/, "").split(/\r?\n/).filter(Boolean);
	const names = head.split("\t");
	const at = (name: string) => {
		const i = names.indexOf(name);
		if (i < 0) throw new Error(`The file has no "${name}" column.`);
		return i;
	};
	const [city, state, abbr, country, population, latitude, longitude] = ["city", "state", "state_abbr", "country", "population", "latitude", "longitude"].map(at);
	const degrees = (text: string | undefined, most: number) => (text && Math.abs(Number(text)) <= most ? Number(text) : null);
	const rows = new Map<string, PlaceRow>();
	const add = (kind: PlaceRow["kind"], parts: string[], short: string, people: number, lat: number | null = null, lon: number | null = null) => {
		const id = [...parts].reverse().map(slugOf).join("/");
		const had = rows.get(id);
		if (had && had.population >= people) return;
		// A space before every word, so a search can ask for a word's beginning.
		rows.set(id, { id, kind, label: parts.join(", "), name_key: searchKey(parts[0]), search: ` ${searchKey(`${parts.join(" ")} ${short}`)}`, population: people, lat, lon });
	};
	for (const line of lines) {
		const cell = line.split("\t").map((c) => c.trim());
		const nation = COUNTRY[cell[country]] ?? cell[country];
		if (!nation || !cell[city]) continue;
		const people = Math.max(0, Math.round(Number(cell[population]) || 0));
		const short = nation === "United States" ? `${cell[abbr] ?? ""} usa us` : "";
		add(0, [nation], nation === "United States" ? "usa us america" : nation === "United Kingdom" ? "uk" : "", 0);
		if (cell[state]) add(1, [cell[state], nation], short, 0);
		add(2, cell[state] ? [cell[city], cell[state], nation] : [cell[city], nation], short, people, degrees(cell[latitude], 90), degrees(cell[longitude], 180));
	}
	return [...rows.values()];
}
