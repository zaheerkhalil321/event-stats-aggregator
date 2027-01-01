/**
 * The country of a HYROX race, from its city (or, failing that, its name or venue). One list for
 * every importer (sync_calendar.mjs, sync_events.mjs, sync_live.mjs): each had its own short list,
 * and a city missing from it was stored as "International" / XX (67 races, Jan 2027).
 */

export const COUNTRY_NAMES = {
  AE: 'United Arab Emirates', AR: 'Argentina', AT: 'Austria', AU: 'Australia', BE: 'Belgium', BR: 'Brazil',
  CA: 'Canada', CH: 'Switzerland', CL: 'Chile', CN: 'China', DE: 'Germany', DK: 'Denmark', EG: 'Egypt',
  ES: 'Spain', FI: 'Finland', FR: 'France', GB: 'United Kingdom', GR: 'Greece', HK: 'Hong Kong', HU: 'Hungary',
  ID: 'Indonesia', IE: 'Ireland', IN: 'India', IT: 'Italy', JP: 'Japan', KR: 'South Korea', LV: 'Latvia',
  MX: 'Mexico', MY: 'Malaysia', NL: 'Netherlands', NO: 'Norway', NZ: 'New Zealand', PL: 'Poland',
  PT: 'Portugal', QA: 'Qatar', SE: 'Sweden', SG: 'Singapore', TH: 'Thailand', TR: 'Turkey', TW: 'Taiwan',
  US: 'United States', VN: 'Vietnam', ZA: 'South Africa',
};

// City (lower case, no accents) -> country code. Every city HYROX has raced in or announced.
export const CITY_COUNTRY = {
  'abu dhabi': 'AE', dubai: 'AE', sharjah: 'AE',
  'buenos aires': 'AR',
  vienna: 'AT',
  auckland: 'NZ',
  brisbane: 'AU', melbourne: 'AU', perth: 'AU', sydney: 'AU',
  gent: 'BE', ghent: 'BE', mechelen: 'BE', antwerp: 'BE', brussels: 'BE',
  fortaleza: 'BR', 'rio de janeiro': 'BR', 'sao paulo': 'BR',
  ottawa: 'CA', toronto: 'CA', vancouver: 'CA', montreal: 'CA', calgary: 'CA',
  basel: 'CH', geneva: 'CH', 'st. gallen': 'CH', zurich: 'CH',
  santiago: 'CL',
  beijing: 'CN', chengdu: 'CN', guangzhou: 'CN', hangzhou: 'CN', sanya: 'CN', shanghai: 'CN', shenzhen: 'CN', wuhan: 'CN',
  berlin: 'DE', bremen: 'DE', cologne: 'DE', koln: 'DE', dusseldorf: 'DE', essen: 'DE', frankfurt: 'DE', hamburg: 'DE',
  hannover: 'DE', karlsruhe: 'DE', leipzig: 'DE', munchen: 'DE', munich: 'DE', stuttgart: 'DE',
  copenhagen: 'DK',
  cairo: 'EG',
  barcelona: 'ES', bilbao: 'ES', madrid: 'ES', malaga: 'ES', tenerife: 'ES', valencia: 'ES',
  helsinki: 'FI',
  bordeaux: 'FR', lyon: 'FR', marseille: 'FR', nice: 'FR', paris: 'FR', toulouse: 'FR',
  birmingham: 'GB', cardiff: 'GB', glasgow: 'GB', london: 'GB', manchester: 'GB',
  athens: 'GR',
  'hong kong': 'HK',
  budapest: 'HU',
  jakarta: 'ID',
  dublin: 'IE',
  bengaluru: 'IN', bangalore: 'IN', delhi: 'IN', gujarat: 'IN', mumbai: 'IN', noida: 'IN',
  bari: 'IT', bologna: 'IT', milan: 'IT', rimini: 'IT', rome: 'IT', turin: 'IT', verona: 'IT',
  chiba: 'JP', nagoya: 'JP', osaka: 'JP', tokyo: 'JP', yokohama: 'JP',
  incheon: 'KR', seoul: 'KR',
  riga: 'LV',
  acapulco: 'MX', cancun: 'MX', 'ciudad de mexico': 'MX', guadalajara: 'MX', 'mexico city': 'MX', monterrey: 'MX', puebla: 'MX',
  'kuala lumpur': 'MY',
  amsterdam: 'NL', heerenveen: 'NL', maastricht: 'NL', rotterdam: 'NL', utrecht: 'NL',
  oslo: 'NO',
  gdansk: 'PL', katowice: 'PL', krakow: 'PL', poznan: 'PL', warsaw: 'PL',
  lisboa: 'PT', lisbon: 'PT',
  doha: 'QA',
  malmo: 'SE', stockholm: 'SE',
  singapore: 'SG',
  bangkok: 'TH',
  istanbul: 'TR', izmir: 'TR',
  taipei: 'TW',
  anaheim: 'US', atlanta: 'US', boston: 'US', chicago: 'US', dallas: 'US', denver: 'US', 'fort lauderdale': 'US',
  houston: 'US', 'las vegas': 'US', 'los angeles': 'US', miami: 'US', 'miami beach': 'US', minneapolis: 'US',
  nashville: 'US', 'new york': 'US', phoenix: 'US', portland: 'US', 'salt lake city': 'US', 'san diego': 'US',
  tampa: 'US', washington: 'US', 'u.s.': 'US',
  hanoi: 'VN',
  'cape town': 'ZA', johannesburg: 'ZA',
};

const INTERNATIONAL = { name: 'International', code: 'XX' };
const clean = (s) => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Longest names first, so "miami beach" wins over "miami" and "new york" is not read as "york".
const KEYS = Object.keys(CITY_COUNTRY).sort((a, b) => b.length - a.length);
const KEY_RE = KEYS.map((k) => [k, new RegExp(`(?:^|[^a-z])${esc(k)}(?:$|[^a-z])`)]);
const NAME_RE = Object.entries(COUNTRY_NAMES).map(([code, name]) => [code, new RegExp(`(?:^|[^a-z])${esc(clean(name))}(?:$|[^a-z])`)]);

function fromText(text) {
  const t = clean(text);
  if (!t) return null;
  if (CITY_COUNTRY[t]) return CITY_COUNTRY[t];
  for (const [k, re] of KEY_RE) if (re.test(t)) return CITY_COUNTRY[k];
  return null;
}

/**
 * { name, code } of a race. Looks at the city ("Paris - Youngstars", "Helsinki I", "London Excel"
 * all work), then the race name ("HYROX World Championships Manchester 2023"), then a country name
 * in the venue ("…, 9051 Gent, Belgium"). Unknown: International / XX.
 */
export function countryOf({ city, name, venue } = {}) {
  const code = fromText(city) ?? fromText(name) ?? (() => {
    const v = clean(venue);
    if (!v) return null;
    for (const [c, re] of NAME_RE) if (re.test(v)) return c;
    return fromText(v);
  })();
  return code ? { name: COUNTRY_NAMES[code], code } : INTERNATIONAL;
}

/** True for codes that mean "not known" (never overwrite a known country with one). */
export const isUnknownCountry = (code) => !code || code === 'XX' || code === 'INT';
