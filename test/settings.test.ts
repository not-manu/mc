import { describe, expect, test } from "bun:test";
import { homedir } from "node:os";
import { join } from "node:path";
import { loadSettings, parseSettings } from "../src/settings.ts";
import { scratch } from "./scratch.ts";

describe("settings", () => {
  test("reads the domain and expands the home folder", () => {
    expect(parseSettings({ domain: "mc.example.com", home: "~/games/mc/" })).toEqual({
      domain: "mc.example.com",
      home: `${homedir()}/games/mc/`,
    });
    expect(parseSettings({ domain: "mc.example.co.uk" }).home).toBe(join(homedir(), ".mc"));
  });

  test.each(["example.com", "MC.example.com", "*.example.com", ".example.com", "mc.example.com.", "mc example.com", "", undefined, 5])(
    "rejects the domain %p",
    (domain) => expect(() => parseSettings({ domain })).toThrow('needs a "domain"'),
  );

  test.each(["games", "./games", "~other/games", "", 5])("rejects the home %p", (home) =>
    expect(() => parseSettings({ domain: "mc.example.com", home })).toThrow('needs a "home"'),
  );

  test("explains what to do with no file or a broken one", async () => {
    const path = join(await scratch("settings-"), "config.json");
    await expect(loadSettings(path)).rejects.toThrow("mc.example.com");
    await Bun.write(path, "{");
    await expect(loadSettings(path)).rejects.toThrow("not valid JSON");
  });
});
