import { describe, expect, it } from "vitest";
import { clampQueueWidth, MIN_QUEUE_WIDTH } from "../client/queue-width";

describe("queue column width", () => {
  it("keeps a width inside the bounds", () => {
    expect(clampQueueWidth(420.4, 1400)).toBe(420);
    expect(clampQueueWidth(100, 1400)).toBe(MIN_QUEUE_WIDTH);
    expect(clampQueueWidth(2000, 2400)).toBe(720);
  });

  it("leaves the ask room on a narrow window", () => {
    expect(clampQueueWidth(700, 1000)).toBe(600);
  });

  it("never goes below the minimum, however narrow the window", () => {
    expect(clampQueueWidth(500, 500)).toBe(MIN_QUEUE_WIDTH);
  });
});
