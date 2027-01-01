/**
 * Small clean-ups for race info copied from hyrox.com event pages.
 */

/**
 * Venue text without the page's "Event Location:" label; null for placeholders
 * ("VENUE INFORMATION COMING SOON", "TBC", "TBA").
 */
export function cleanVenue(venue) {
  if (venue == null) return null;
  const v = String(venue).replace(/^\s*event\s+location\s*:\s*/i, '').trim();
  if (!v || /^(venue information coming soon|tbc|tba|to be (announced|confirmed))\.?$/i.test(v)) return null;
  return v;
}
