/**
 * Validates the offset value entered by the user.
 *
 * An empty value, the value 1 (which means no offset) or a non-numeric value
 * must never create a new mesh or alter the existing model. Keeping the rule in
 * a pure, dependency-free module makes it easy to test and reuse.
 * @param {String|Number} value The raw value of the offset input
 * @returns {Boolean} true if the value is a usable offset
 */
export const isValidOffset = (value) => {
  if (value === undefined || value === null) {
    return false;
  }

  const trimmed = String(value).trim();

  if (trimmed === "") {
    return false;
  }

  const parsed = Number(trimmed);

  return Number.isFinite(parsed) && parsed !== 1;
};
