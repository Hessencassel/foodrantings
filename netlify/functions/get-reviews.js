// netlify/functions/get-reviews.js
// Returns reader-submitted rants (Netlify Forms "rant-submission") as JSON
// for the front end, after running each one through a spam filter.
//
// Clean rants are returned (published). Rants that trip the filter are NOT
// returned; they stay in the Netlify Forms dashboard for you to look at.
// To publish one that was wrongly flagged, add its submission ID to the
// APPROVED_IDS environment variable (comma-separated).
//
// Environment variables (Netlify → Site configuration → Environment variables):
//   PUBLIC_RANTS_ENABLED  — must be "true" or nothing is published (kill switch)
//   NETLIFY_ACCESS_TOKEN  — personal access token from app.netlify.com/user/applications
//   NETLIFY_SITE_ID       — Site configuration → General → Site ID
//   APPROVED_IDS          — optional, submission IDs to publish even if flagged
//   BLOCKED_IDS           — optional, submission IDs to never publish

// ── Spam filter ────────────────────────────────────────────────
// Values the real form can produce. Bots that post directly to Netlify
// fill these with junk (e.g. rating = "rant-submission"), so anything
// outside these lists is flagged.
const VALID_RATINGS = ['1-2', '3-4', '5-6', '7-8', '9-10'];
const VALID_NEIGHBORHOODS = [
  'North', 'South', 'East', 'West', 'Northeast', 'Northwest', 'Southeast',
  'Southwest', 'Downtown', 'Central', 'Waynedale', 'Other / Outside Fort Wayne',
];
const VALID_CUISINES = [
  'Mexican', 'Italian', 'Pizza', 'American', 'Steakhouse', 'Breakfast',
  'Fast Food', 'Irish Pub', 'Pub', 'Bar & Grill', 'Other',
];

// Photos must come from this site's own Cloudinary uploads. Anything else
// is flagged (it is also an injection risk in the card's onclick handler).
const PHOTO_URL = /^https:\/\/res\.cloudinary\.com\/dzvtluja5\/image\/upload\/[A-Za-z0-9_\-.\/]+$/;

// Adult / spam terms (whole words, case-insensitive).
const SPAM_WORDS = new RegExp('\\b(' + [
  'porn', 'porno', 'pornhub', 'xxx', 'xvideos', 'hentai', 'milf', 'bdsm',
  'nude', 'nudes', 'nsfw', 'sex', 'sexy', 'hardcore', 'pussy', 'boobs',
  'escort', 'escorts', 'camgirl', 'camgirls', 'webcam', 'onlyfans', 'hookup',
  'hot singles', 'dating site', 'viagra', 'cialis', 'casino', 'slots',
  'betting', 'bet365', 'crypto', 'bitcoin', 'forex', 'payday', 'loan',
  'loans', 'seo', 'backlink', 'backlinks', 'telegram', 'whatsapp',
].join('|') + ')\\b', 'i');

const LINK = /(https?:\/\/\S+|www\.\S+|\b[a-z0-9-]+\.(com|net|org|ru|xyz|top|info|biz|io|co|tk|click|site|online)\b)/gi;

// Returns a list of reasons; empty list = clean.
function spamReasons(d) {
  const reasons = [];
  const restaurant = (d.restaurant || '').trim();
  const author = (d.author || '').trim();
  const rant = (d.rant || '').trim();

  if (d['bot-field']) reasons.push('honeypot filled');
  if (!VALID_RATINGS.includes(d.rating)) reasons.push('invalid rating');
  if (!VALID_NEIGHBORHOODS.includes(d.neighborhood)) reasons.push('invalid neighborhood');
  if (!VALID_CUISINES.includes(d.cuisine)) reasons.push('invalid cuisine');
  if (rant.length < 20) reasons.push('rant too short');
  if (rant.length > 5000) reasons.push('rant too long');
  if (restaurant.length > 100 || author.length > 60) reasons.push('field too long');

  const allText = [restaurant, author, rant].join(' ');
  if (SPAM_WORDS.test(allText)) reasons.push('spam keyword');
  if ((rant.match(LINK) || []).length > 1) reasons.push('multiple links');
  if (LINK.test(restaurant + ' ' + author)) reasons.push('link in name field');
  LINK.lastIndex = 0;

  const photos = (d.photo_urls || d.photo_url || '').split(',').map(u => u.trim()).filter(Boolean);
  if (photos.length > 5 || photos.some(u => !PHOTO_URL.test(u))) reasons.push('bad photo url');

  return reasons;
}

const idList = v => (v || '').split(',').map(s => s.trim()).filter(Boolean);

const json = (statusCode, body) => ({
  statusCode,
  headers: {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-store',
  },
  body: JSON.stringify(body),
});

exports.handler = async () => {
  // KILL SWITCH: nothing is published unless PUBLIC_RANTS_ENABLED=true.
  if (process.env.PUBLIC_RANTS_ENABLED !== 'true') return json(200, []);

  const { NETLIFY_ACCESS_TOKEN, NETLIFY_SITE_ID } = process.env;
  if (!NETLIFY_ACCESS_TOKEN || !NETLIFY_SITE_ID) {
    return json(500, { error: 'Missing environment variables.' });
  }

  const approved = new Set(idList(process.env.APPROVED_IDS));
  const blocked = new Set(idList(process.env.BLOCKED_IDS));

  try {
    // 1. Find the form named "rant-submission"
    const formsRes = await fetch(
      `https://api.netlify.com/api/v1/sites/${NETLIFY_SITE_ID}/forms`,
      { headers: { Authorization: `Bearer ${NETLIFY_ACCESS_TOKEN}` } }
    );
    const forms = await formsRes.json();
    const rantForm = forms.find(f => f.name === 'rant-submission');
    if (!rantForm) return json(200, []);

    // 2. Fetch submissions Netlify's own spam check let through
    const subRes = await fetch(
      `https://api.netlify.com/api/v1/forms/${rantForm.id}/submissions?verified=true&per_page=100`,
      { headers: { Authorization: `Bearer ${NETLIFY_ACCESS_TOKEN}` } }
    );
    const submissions = await subRes.json();

    // 3. Publish clean ones (plus any you approved); hold the rest
    const published = submissions.filter(s => {
      if (blocked.has(s.id)) return false;
      if (approved.has(s.id)) return true;
      return spamReasons(s.data || {}).length === 0;
    });

    // 4. Shape the data for the front end
    const reviews = published.map(s => {
      const photos = (s.data.photo_urls || s.data.photo_url || '')
        .split(',').map(u => u.trim()).filter(u => PHOTO_URL.test(u)).join(',');
      return {
        id: s.id,
        restaurant: s.data.restaurant || 'Unknown',
        rating: s.data.rating || '?',
        rant: s.data.rant || '',
        author: s.data.author || 'Anonymous Eater',
        neighborhood: s.data.neighborhood || '',
        cuisine: s.data.cuisine || '',
        photo_url: '',
        photo_urls: photos,
        date: new Date(s.created_at).toLocaleDateString('en-US', { month: 'short', year: 'numeric' }),
      };
    });

    return json(200, reviews);
  } catch (err) {
    return json(500, { error: 'Could not load reviews.' });
  }
};

// Exported for testing.
exports.spamReasons = spamReasons;
