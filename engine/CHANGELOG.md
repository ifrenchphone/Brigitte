# Changelog

## v1.1 — 2026-10-27

### New
- **Videos**: video tweets show a thumbnail and a "▶ Video" link that plays in
  the native iOS player (480p H.264, the best iOS 6 can decode).
- **Trends**: real trends from X's Explore tab, including "View all trends".
- **Discover tab**: filled with trending topics and tweet previews.

### Improved
- **Search**: cached results, Top / Latest (`result_type`), "load older tweets"
  (`max_id`, `page`), better ranking of account suggestions while typing.
- **Images**: readable proxy URLs (`/m/<host>/<path>`) so the app can pick
  sharper avatar and photo sizes; always JPEG/PNG, never WebP.
- **Speed**: app requests (search, profiles, tweets) run on their own browser
  tab and no longer wait for the background timeline sweep.

### Fixed
- **Profiles** showed no tweets: X renamed `UserTweets` to
  `UserOriginalsTimeline`. Profiles now load in about 7 s and refresh every 5 min.
- **Profile stats**: tweet and like counts were stuck at 0, and the
  "Following" state was wrong (new X user format).
- `/1/search.json`, called by the app, now returns results.

## v1.0 — 2026-09

First release: home timeline, mentions, profiles, photos, search and direct
messages, with a one-file installer for Mac, Linux and Windows.
