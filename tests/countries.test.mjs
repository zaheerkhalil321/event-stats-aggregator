import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { countryOf, isUnknownCountry } from '../scripts/lib/countries.mjs';

describe('race country', () => {
  it('knows the cities that used to come out as International', () => {
    for (const [city, code] of [['Gent', 'BE'], ['Vancouver', 'CA'], ['Kuala Lumpur', 'MY'], ['Nashville', 'US'], ['Dublin', 'IE'],
      ['Utrecht', 'NL'], ['Rio de Janeiro', 'BR'], ['Cairo', 'EG'], ['Guangzhou', 'CN'], ['Budapest', 'HU'], ['Oslo', 'NO'],
      ['Lisboa', 'PT'], ['Santiago', 'CL'], ['Salt Lake City', 'US'], ['Gujarat', 'IN']]) {
      assert.equal(countryOf({ city }).code, code, city);
    }
  });
  it('reads side events, numbered and venue-named cities', () => {
    assert.equal(countryOf({ city: 'Paris - Youngstars' }).code, 'FR');
    assert.equal(countryOf({ city: 'Helsinki I' }).code, 'FI');
    assert.equal(countryOf({ city: 'London Excel' }).code, 'GB');
    assert.equal(countryOf({ city: 'München' }).code, 'DE');
    assert.equal(countryOf({ city: 'Düsseldorf' }).code, 'DE');
    assert.equal(countryOf({ city: 'Miami Beach' }).code, 'US');
  });
  it('falls back to the race name, then a country named in the venue', () => {
    assert.equal(countryOf({ city: 'World', name: 'HYROX World Championships Manchester 2023' }).code, 'GB');
    assert.equal(countryOf({ city: 'Somewhere', venue: 'Event Location: Hall 1, 9051 Nowhere, Belgium' }).code, 'BE');
  });
  it('unknown stays International / XX, and names come with the code', () => {
    assert.deepEqual(countryOf({ city: 'Leon' }), { name: 'International', code: 'XX' });
    assert.deepEqual(countryOf({ city: 'Nashville' }), { name: 'United States', code: 'US' });
    assert.ok(isUnknownCountry('XX') && isUnknownCountry('INT') && isUnknownCountry(null) && !isUnknownCountry('DE'));
  });
});
