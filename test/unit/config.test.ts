import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.ts";

describe("loadConfig", () => {
  it("fills defaults when only the project is set", () => {
    const c = loadConfig({ GOOGLE_CLOUD_PROJECT: "p1" });
    expect(c).toMatchObject({ port: 8080, ordersTopic: "orders", deadLetterTopic: "orders-dead-letter", maxAttempts: 5 });
  });

  it("reads PORT as Cloud Run sets it", () => {
    expect(loadConfig({ GOOGLE_CLOUD_PROJECT: "p1", PORT: "9090" }).port).toBe(9090);
  });

  it("refuses to start without a project", () => {
    expect(() => loadConfig({})).toThrow(/GOOGLE_CLOUD_PROJECT/);
  });

  it("refuses a short push token", () => {
    expect(() => loadConfig({ GOOGLE_CLOUD_PROJECT: "p1", PUSH_TOKEN: "short" })).toThrow(/PUSH_TOKEN/);
  });

  it("refuses a nonsense port", () => {
    expect(() => loadConfig({ GOOGLE_CLOUD_PROJECT: "p1", PORT: "99999" })).toThrow(/PORT/);
  });
});
