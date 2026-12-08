import { test } from "node:test";
import assert from "node:assert/strict";
import { fieldLabelForPlace } from "./address.js";

test("a named place shows its name, not Google's area-only address", () => {
  // Real Places result for "Bryant Park": formatted_address has no street.
  const place = { name: "Bryant Park", formatted_address: "New York, NY 10018, USA" };
  assert.equal(fieldLabelForPlace(place), "Bryant Park");
});

test("a business with a street address still shows its name", () => {
  const place = { name: "Chelsea Market", formatted_address: "75 9th Ave, New York, NY 10011, USA" };
  assert.equal(fieldLabelForPlace(place), "Chelsea Market");
});

test("a typed street address keeps the full address", () => {
  // For address results Google's name is just the street part of the address.
  const place = { name: "350 5th Ave", formatted_address: "350 5th Ave, New York, NY 10118, USA" };
  assert.equal(fieldLabelForPlace(place), "350 5th Ave, New York, NY 10118, USA");
});

test("falls back to whichever of name/address exists", () => {
  assert.equal(fieldLabelForPlace({ name: "Somewhere" }), "Somewhere");
  assert.equal(fieldLabelForPlace({ formatted_address: "Wien, Austria" }), "Wien, Austria");
  assert.equal(fieldLabelForPlace({}), "");
  assert.equal(fieldLabelForPlace(null), "");
});
