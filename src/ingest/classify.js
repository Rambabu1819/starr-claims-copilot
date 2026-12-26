// Page classification from OCR text (fuzzy: OCR makes small errors).
export function classifyPage(text) {
  const t = String(text ?? '');
  if (/FINAL\s*BILL|INVOICE|Particulars|Bill\s*No/i.test(t) && /TOTAL|Amount/i.test(t)) return 'bill';
  if (/DISCHARGE\s*SUMMARY|Date\s*of\s*admission|Course\s*in\s*hospital/i.test(t)) return 'discharge';
  if (/STARR\s*HEALTH|Member\s*:|Sum\s*insur|Plan\s*:/i.test(t) && /Policy\s*No|Member/i.test(t)) return 'id';
  if (/Laborator|Diagnostics\s*Lab|g\/dL|\/cumm|Collected/i.test(t)) return 'lab';
  if (/\bRx\b|\bTab\b|\bCap\b|\bSyp\b|MBBS/i.test(t)) return 'prescription';
  return 'other';
}
