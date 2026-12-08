# Akshat weds Prachi · Guest photo wall

Guests scan a QR code, type their name and share photos. Good photos appear on the LED screens at the venue within seconds.

| Page | Who | What |
|---|---|---|
| `/?c=CODE` | Guests (opened by the QR code) | Enter name, add photos, see which are on the screens, remove their own |
| `/show?c=CODE` | LED screens | Full-screen slideshow, new photos first, guest name and a "scan to share" QR in the corner |
| `/admin` | Hosts | QR card to print, slideshow link, settings, hide/delete photos, guest limits, download everything as .zip |

Everything runs on the existing `album-shortlist` Cloudflare Worker (it deploys from `main`). The previous album-picker app is kept on the `backup/album-shortlist-picker` branch.

## How photos are checked

On the guest's phone, before uploading (no AI needed):
- **too dark**: average brightness very low, or 80% of the photo near black (pocket shots, lens covered)
- **too bright or washed out**: 40% or more of the photo blown out to white
- **flat or blank**: almost no difference between the darkest and brightest parts (grey frames, fog, a wall, a black or white screen)
- **too blurry**: the photo is split into a 4x4 grid and the sharpest square must pass, so a sharp face with a soft background is fine but camera shake is not
- **too small**: shorter side under 720 px
- **screenshots**: PNG/GIF/WebP files, and JPEGs at an exact phone-screen width, tall, with no camera information
- **taken before the wedding** (optional): if hosts set a start date in admin, photos whose camera date is earlier are skipped. Photos without a date (e.g. forwarded on WhatsApp) are allowed
- **repeats**: the same photo again, even resized or brightened
- Accepted photos are resized to 2048 px (good on any LED wall, about 0.3 to 1 MB each), which also strips location data

On the server:
- event code from the QR, guest known and not paused, uploads open, per-guest limit (default 30, changeable; +10 for one guest from the admin page)
- duplicate check across all guests (a resized or re-sent copy of a photo already on the wall is refused)
- AI check with Workers AI (Llama 4 Scout vision): rejects nudity, violence, rude gestures or text, screenshots, memes, documents, photos of screens and blank frames. Rejected photos don't count towards the guest's limit and stay visible to hosts, who can still show them.
- If the AI check is unavailable, photos are shown anyway (hosts can hide them). Hosts can switch to "approve every photo" or "no check" in Settings.

No phone number or email is asked. A guest is remembered on their phone; the limit is per phone.

## Setup

1. **Admin password**: the Worker already has the secret `KEY` from the old app. That is the `/admin` password. Change it under Workers > album-shortlist > Settings > Variables and Secrets if you like.
2. **Deploys**: pushes to `main` deploy through Cloudflare Builds (deploy command `npx wrangler deploy`).
3. **More storage (recommended before the wedding)**: photos are kept in D1 until R2 is on. D1's free plan holds about 1,000 photos. To use R2 (10 GB free):
   - Cloudflare dashboard > R2 > enable it (asks for a card, free tier is not charged)
   - create a bucket named `akshat-prachi-photos`
   - in `wrangler.toml`, remove the `#` from the three `r2_buckets` lines and push to `main`
   New photos then go to R2; photos already in D1 keep working.
4. **AI check cost**: Workers AI's free allowance covers a few hundred photo checks a day. On the Workers paid plan ($5/month) a thousand photos cost well under $1. When the free allowance runs out, photos are shown without the check.

## At the wedding

- Before printing cards: delete test photos (Settings > Delete all) and press "Make a new QR code" if test links were shared around.
- Print the QR table card from `/admin` > Share (A5), or download the QR image for standees.
- LED screens: open the slideshow link in the screen controller's browser, or plug in a laptop / Fire TV stick / Chromecast with a browser via HDMI. Tap once for full screen. Options in the link: `s=8` seconds per photo, `qr=0` hides the corner QR, `names=0` hides names. Space or Enter pauses, right arrow skips.
- After the wedding: `/admin` > Photos > Download on-screen photos (.zip), in parts of 150.

## Local testing

```
echo KEY=testpw > .dev.vars
npx wrangler dev --local
```
(The AI check needs a Cloudflare login, so locally photos are shown without it.)
