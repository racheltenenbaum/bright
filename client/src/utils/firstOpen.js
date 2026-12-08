// The phone app shows the "to the sun" home page only on its very first
// open; after that it opens straight to route planning. The website keeps
// its home page, which is what new visitors land on.
export const HOME_SEEN_KEY = "bright_home_seen";

// Data only someone who has used the app before would have, so people who
// used it before this change aren't shown the home page one more time.
const RETURNING_USER_KEYS = ["user", "token", "bright_lat"];

export function shouldSkipHome({ isNative, storage }) {
  if (!isNative) return false;
  return [HOME_SEEN_KEY, ...RETURNING_USER_KEYS].some((k) => storage.getItem(k) !== null);
}

export function markHomeSeen(storage) {
  storage.setItem(HOME_SEEN_KEY, "1");
}
