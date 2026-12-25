// Names and notes come from the public. A cell starting with = + - or @ runs as
// a formula in Excel and Sheets, so text like that gets a leading apostrophe.
// Plain numbers (including negatives and phone numbers) are left alone.
export function csvCell(v) {
  let s = String(v ?? '');
  if (/^[=+\-@\t\r]/.test(s) && !/^[+-]?[\d.]+$/.test(s)) s = "'" + s;
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
