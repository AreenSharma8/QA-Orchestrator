import test from "node:test";
import assert from "node:assert";
import { legacyTotal } from "./src/legacy.js";
test("legacyTotal sums prices", () => assert.equal(legacyTotal([{ price: 1 }, { price: 2 }]), 3));
