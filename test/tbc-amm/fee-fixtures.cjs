"use strict";

// Explicit test data only. The SDK has no numbered fee presets.
const RATE_KEYS = Object.freeze(['lpFeeRate', 'taxFeeRate', 'serviceProviderFeeRate', 'protocolFeeRate']);
const FEE_CASES = Object.freeze([
  { lpFeeRate: 25, taxFeeRate: 0, serviceProviderFeeRate: 0, protocolFeeRate: 10,
    feeAddress: '13oCEJaqyyiC8iRrfup6PDL2GKZ3xQrsZL' },
  { lpFeeRate: 5, taxFeeRate: 0, serviceProviderFeeRate: 20, protocolFeeRate: 10,
    feeAddress: '1Fa6Uy64Ub4qNdB896zX2pNMx4a8zMhtCy' },
  { lpFeeRate: 5, taxFeeRate: 100, serviceProviderFeeRate: 20, protocolFeeRate: 10,
    feeAddress: '125fTLNsraQxTYqT4EeQNF2ggzcqicveKL' },
  { lpFeeRate: 5, taxFeeRate: 300, serviceProviderFeeRate: 20, protocolFeeRate: 10,
    feeAddress: '19DetoaaohQkjFVJ6oGXd83xhZYQSbpE1g' },
  { lpFeeRate: 5, taxFeeRate: 500, serviceProviderFeeRate: 20, protocolFeeRate: 10,
    feeAddress: '15EKrhuD8Yf3SfhjAgbizYqfnBbKh9ZMZ7' },
  { lpFeeRate: 200, taxFeeRate: 100, serviceProviderFeeRate: 20, protocolFeeRate: 10,
    feeAddress: '1N7rf2AuAHB2aCrVgnbQhSWhaUVk3rGhjm' },
].map(Object.freeze));
const DEFAULT_FEE_CONFIG = FEE_CASES[0];
const CUSTOM_FEE_CONFIG = Object.freeze({ lpFeeRate: 5, taxFeeRate: 37,
  serviceProviderFeeRate: 61, protocolFeeRate: 32,
  feeAddress: '1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH' });
function feeConfig(caseId = 1) {
  const result = FEE_CASES[caseId - 1];
  if (!result) throw new Error('Unknown test fee case');
  return result;
}
function ratesOnly(config) { return Object.fromEntries(RATE_KEYS.map(key => [key, config[key]])); }
function feePolicy(caseId = 1) {
  const { resolveSwapFeePolicy } = require('../../lib/util/tbc-amm/fees');
  const config = feeConfig(caseId);
  return resolveSwapFeePolicy(ratesOnly(config), config.feeAddress);
}
module.exports = { RATE_KEYS, FEE_CASES, DEFAULT_FEE_CONFIG, CUSTOM_FEE_CONFIG, feeConfig, ratesOnly, feePolicy };
