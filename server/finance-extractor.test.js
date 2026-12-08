import test from 'node:test';
import assert from 'node:assert/strict';
import { hasFinanceDetails, parseFinanceTransactionText } from './finance-extractor.js';

test('extracts an Indian UPI expense from a receipt and ignores balances and reference ids', () => {
  const details = parseFinanceTransactionText(`
    Payment Successful
    UPI payment
    Paid to: Asha Sharma
    Amount: INR 1,250.00
    Date: 08/12/2026
    Transaction ID: 9876543210
    Available balance: INR 18,700.00
  `);

  assert.equal(details.amount, 1250);
  assert.equal(details.date, '2026-12-08');
  assert.equal(details.paymentMode, 'UPI');
  assert.equal(details.counterpartyName, 'Asha Sharma');
  assert.equal(details.type, 'expense');
});

test('extracts incoming bank transfers and named-month dates', () => {
  const details = parseFinanceTransactionText(`
    Bank Transfer
    Received from: Example University
    Amount credited: Rs. 25,000.00
    Date: Dec 8, 2026
    Transaction credited successfully
  `);

  assert.equal(details.amount, 25000);
  assert.equal(details.date, '2026-12-08');
  assert.equal(details.paymentMode, 'Bank Transfer');
  assert.equal(details.counterpartyName, 'Example University');
  assert.equal(details.type, 'income');
});

test('accepts ISO dates and card/cash payment hints', () => {
  assert.equal(parseFinanceTransactionText('Paid with Visa card\nTotal amount: ₹499\n2026-11-02').date, '2026-11-02');
  assert.equal(parseFinanceTransactionText('Cash payment received\nAmount: 500.00').paymentMode, 'Cash');
  assert.equal(parseFinanceTransactionText('Paid with Visa card\nTotal amount: ₹499').paymentMode, 'Card');
  assert.equal(parseFinanceTransactionText('Debit transaction\nAmount: ₹499').type, 'expense');
  assert.equal(parseFinanceTransactionText('Google Pay payment\nAmount: ₹499').paymentMode, 'UPI');
});

test('does not mistake account balances or reference numbers for transaction amount', () => {
  const details = parseFinanceTransactionText(`
    UPI payment successful
    UTR: 123456789012
    Available balance: ₹9,999.00
  `);

  assert.equal(details.amount, null);
});

test('rejects invalid calendar dates and reports empty documents as unreadable', () => {
  assert.equal(parseFinanceTransactionText('Payment sent\nAmount: ₹1,000\nDate: 31/02/2026').date, null);
  assert.equal(hasFinanceDetails(parseFinanceTransactionText('')), false);
});
