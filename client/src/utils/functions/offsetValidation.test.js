import { isValidOffset } from "./offsetValidation";

describe("isValidOffset", () => {
  it.each([
    ["empty string", ""],
    ["whitespace only", "   "],
    ["undefined", undefined],
    ["null", null],
    ["the value 1 as string", "1"],
    ["the value 1 as number", 1],
    ["non numeric text", "abc"],
    ["text containing a number", "2mm"],
  ])("rejects %s without creating a mesh", (_label, value) => {
    expect(isValidOffset(value)).toBe(false);
  });

  it.each([
    ["a positive offset", "2"],
    ["a negative offset", "-1.5"],
    ["a decimal offset", "0.5"],
    ["a numeric value", 3],
    ["a value with surrounding spaces", "  2  "],
  ])("accepts %s", (_label, value) => {
    expect(isValidOffset(value)).toBe(true);
  });
});
