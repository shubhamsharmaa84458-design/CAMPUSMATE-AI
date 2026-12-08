const PAYMENT_MODES = new Set(['Cash', 'UPI', 'Bank Transfer', 'Card', 'Other']);

function isValidDate(year, month, day) {
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function parseDate(text) {
  const iso = text.match(/\b(20\d{2})[-/.](\d{1,2})[-/.](\d{1,2})\b/);
  if (iso) return isValidDate(Number(iso[1]), Number(iso[2]), Number(iso[3]));

  const dayFirst = text.match(/\b(\d{1,2})[-/.](\d{1,2})[-/.](20\d{2})\b/);
  if (dayFirst) return isValidDate(Number(dayFirst[3]), Number(dayFirst[2]), Number(dayFirst[1]));

  const monthNames = 'jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?';
  const named = text.match(new RegExp(`\\b(${monthNames})\\s+(\\d{1,2})(?:st|nd|rd|th)?[,]?\\s+(20\\d{2})\\b|\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(${monthNames})[,]?\\s+(20\\d{2})\\b`, 'i'));
  if (!named) return null;
  const monthText = named[1] || named[5];
  const month = 'jan feb mar apr may jun jul aug sep oct nov dec'.split(' ').findIndex((value) => monthText.toLowerCase().startsWith(value)) + 1;
  return named[1]
    ? isValidDate(Number(named[3]), month, Number(named[2]))
    : isValidDate(Number(named[6]), month, Number(named[4]));
}

function parseAmount(text) {
  const lines = text.split(/\r?\n/).map((line) => line.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const candidates = [];
  lines.forEach((line, index) => {
    if (/\b(?:balance|available|opening|closing|reference|transaction\s*(?:id|no|number)|txn\s*(?:id|no)|utr|account\s*(?:no|number))\b/i.test(line)) return;
    const currencyAmount = line.match(/(?:₹|INR\b|Rs\.?)\s*([\d][\d,]*(?:\.\d{1,2})?)|([\d][\d,]*\.\d{2})(?=$|[\s).])/i);
    const labelledAmount = line.match(/\b(?:amount|total(?:\s+amount)?|paid|sent|received|debited|credited|withdrawn)\b[^\d]{0,32}([\d][\d,]*(?:\.\d{1,2})?)/i);
    const match = currencyAmount || labelledAmount;
    if (!match) return;
    const amount = Number((match[1] || match[2]).replace(/,/g, ''));
    if (!Number.isFinite(amount) || amount <= 0) return;
    const labelPriority = /\bamount\b/i.test(line) ? 0
      : /\b(?:total|paid|sent|received|debited|credited|withdrawn)\b/i.test(line) ? 1 : 2;
    candidates.push({ amount, labelPriority, index });
  });
  candidates.sort((a, b) => a.labelPriority - b.labelPriority || a.index - b.index);
  return candidates[0]?.amount ?? null;
}

function parseCounterparty(text) {
  const patterns = [
    /\b(?:paid\s+to|sent\s+to|transferred\s+to|transfer\s+to|beneficiary|payee|merchant)\s*[:-]?\s*([^\r\n]+)/i,
    /\b(?:received\s+from|credited\s+by|payment\s+from)\s*[:-]?\s*([^\r\n]+)/i,
  ];
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (!match) continue;
    const name = match[1]
      .replace(/\s+\b(?:amount|date|time|upi\s*id|account|reference|transaction|txn|status)\b.*$/i, '')
      .replace(/[|,;]+$/g, '')
      .trim();
    if (name.length >= 2 && !/^[\d\s.,/-]+$/.test(name)) return name.slice(0, 160);
  }
  return null;
}

export function parseFinanceTransactionText(input) {
  const text = String(input || '').replace(/\f/g, '\n').replace(/\u00a0/g, ' ');
  const normalized = text.replace(/[ \t]+/g, ' ');
  const lower = normalized.toLowerCase();
  const amount = parseAmount(normalized);
  const date = parseDate(normalized);
  const paymentMode = /\b(?:upi|google\s*pay|gpay|phonepe|paytm|bhim)\b/i.test(normalized) ? 'UPI'
    : /\b(?:neft|imps|rtgs|bank\s+transfer|wire\s+transfer)\b/i.test(normalized) ? 'Bank Transfer'
      : /\b(?:visa|mastercard|credit\s+card|debit\s+card|card\s+payment)\b/i.test(normalized) ? 'Card'
        : /\bcash\b/i.test(normalized) ? 'Cash'
          : null;
  const type = /\b(?:credit(?:ed)?|received|deposit(?:ed)?|refund(?:ed)?|cashback)\b/i.test(lower) ? 'income'
    : /\b(?:debit(?:ed)?|paid|sent|withdrawn|purchase|payment\s+successful)\b/i.test(lower) ? 'expense'
      : null;
  const descriptions = normalized.split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length >= 4
      && line.length <= 160
      && !/\b(?:amount|balance|available|date|time|reference|transaction\s*(?:id|no)|txn|utr|account|status|successful|completed)\b/i.test(line)
      && !/^(?:₹|INR\b|Rs\.?)/i.test(line));
  return {
    amount,
    date,
    paymentMode: PAYMENT_MODES.has(paymentMode) ? paymentMode : null,
    counterpartyName: parseCounterparty(normalized),
    note: descriptions || null,
    type,
  };
}

export function hasFinanceDetails(details) {
  return Boolean(details && Object.values(details).some((value) => value !== null && value !== ''));
}
