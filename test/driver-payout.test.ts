import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { computeDriverPayout, type PayoutConfig } from "../src/services/driverPayout.service";

// Illustrative numbers only: the real ones are a business decision.
const cfg: PayoutConfig = { basePaise: 3000, perKmPaise: 800, freeKm: 2, freeWaitMinutes: 5, perWaitMinutePaise: 100, minPaise: 3500, maxPaise: 12000, cancellationPaise: 2000 };

describe("driver payout calculation (proposal, not in use)", () => {
  it("pays the base within the free distance, then per kilometre", () => {
    assert.equal(computeDriverPayout(cfg, { distanceKm: 1.5 }).totalPaise, 3500, "raised to the minimum");
    assert.equal(computeDriverPayout(cfg, { distanceKm: 5 }).totalPaise, 3000 + 3 * 800);
  });
  it("pays waiting only past the free minutes, and caps the total", () => {
    assert.equal(computeDriverPayout(cfg, { distanceKm: 5, waitMinutes: 8 }).waitPaise, 300);
    assert.equal(computeDriverPayout(cfg, { distanceKm: 50 }).totalPaise, 12000);
  });
  it("applies an admin adjustment, and a fixed fee when cancelled after assignment", () => {
    assert.equal(computeDriverPayout(cfg, { distanceKm: 5, adjustmentPaise: 500 }).totalPaise, 3000 + 3 * 800 + 500);
    assert.equal(computeDriverPayout(cfg, { distanceKm: 9, cancelledAfterAssignment: true }).totalPaise, 2000);
  });
  it("never goes negative or non-integer", () => {
    const r = computeDriverPayout({ ...cfg, minPaise: 0 }, { distanceKm: 0.3, adjustmentPaise: -9999 });
    assert.equal(r.totalPaise, 0);
    assert.ok(Number.isInteger(computeDriverPayout(cfg, { distanceKm: 3.3333 }).totalPaise));
  });
});
